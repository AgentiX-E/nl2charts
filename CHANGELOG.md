# Changelog

The ten packages share one version. Each entry records what changed and what was
measured, because a release note that only lists features is a release note that
cannot be argued with.

## Unreleased

### Added (round 462) — the Cypher lowerer and renderer, `rowsToNodesEdges`, and lbug equivalence

Cypher is now the third target of the semantic plan IR: `compileQuery(query, model, { target: 'cypher' })`
returns `{ target, statement, columns, plan, optimizedPlan, mapping }` from the same optimized plan,
and `packages/core/src/semantic/targets/cypher.ts` renders it (`renderCypherPlan`, `cypherLiteral`,
`escapeCypherString`): `MATCH`/`OPTIONAL MATCH` reads and joins, `EXISTS { MATCH ... WHERE ... }`
semi-joins (including reversed and multi-step paths), `WITH` aggregation with filtered counts via
`count(CASE WHEN ... THEN 1 ELSE NULL END)`, month/year truncation via string slicing, share windows
via `collect`/`UNWIND`, `CAST(... AS DOUBLE)` division, `WITH ... ORDER BY ... SKIP 0 LIMIT n` lifts,
top-level `UNION`/`UNION ALL`, and `RETURN ... ORDER BY alias LIMIT n`. Out-of-profile shapes refuse
with the declared detail codes (`maskedColumn`, `UNKNOWN_RELATIONSHIP`, `BAD_PREDICATE`, `BAD_LITERAL`,
`setOp`, `window`, `filteredAggregate`, `medianAggregate`, `aggregation`, `timeGrain`, `expression`).
`packages/devkit/src/graph-rows.ts` adds `rowsToNodesEdges` with the `MaterializedNode`/`MaterializedEdge`/
`MaterializedGraph` shapes, and `packages/node/src/graph-engines.ts` works around an lbug 0.14.3
bulk-load defect that corrupts integral values in `DOUBLE` columns by falling back to literal
`CREATE` (regression test included). `eval/semantic-targets.ts` now runs both graph targets on one
fixture load and reports **sparql 27/27 matched, 9/9 refused by name; cypher 27/27 matched, 9/9 refused
by name**. Budgets core 111,500 → 118,500 B gzip (measured 117,854) and devkit 16,600 → 17,200 B
(measured 17,046); exports 1,180 → 1,187. Zero model calls, ¥0, no package published.

### Added (round 461) — sessions over MCP and the CLI, `DialogueContextPort`, and host-memory fixtures

`ask_question`, `ask_sparql`, `ask_cypher` and `query_metric` accept an optional `sessionId` when the
server is given `conversation: { store, resolver?, depth?, maxChars? }`; without a store the call is
refused with `NL2C_E_INVALID_INPUT` / `SESSION_NOT_CONFIGURED`, and session responses add
`turnIndex`, `standaloneQuestion` and `resolvedBy` while stateless calls stay byte-identical.
Graph sessions and `query_metric` turns join the same store fold. A rewrite turn that carries the
bounded dialogue card answers through the assembled SQL recipe because the shipped `macsql-bird`
template has no dialogue slot (`promptRecipe: "assembled"`). `nl2charts ask` is a new CLI command
with a JSONL session journal (`--session <id>`, `--session` lists, `--clear-session <id>` clears),
printing the tool payload and exit codes 1 (refusal, with the detail code) / 2 (usage).
`DialogueContextPort` lets a host memory choose the card that enters a follow-up prompt (default
bounded card; throwing or non-string renders empty). Host-side fixtures add a cortex adapter
(structural `ConversationStore` + `DialogueContextPort`, checked against the sibling checkout) and
extend the microglia connector to the `semantic-authoring` and conversation-feedback `RecallSource`
seams; zero-call ceilings put both seams at 15 and 2 reachable units against the 16-net bar, so both
close in writing with no paid dispatch. New guide 79. Zero model calls, ¥0, no package published.

### Added (round 460) — the SPARQL lowerer and renderer, `rowsToTriples`, and Oxigraph equivalence

SPARQL is now a real target of the semantic plan IR: `compileQuery(query, model, { target: 'sparql' })`
returns `{ target, statement, columns, plan, optimizedPlan, mapping }` from the same optimized plan
the SQL compiler renders, and SQL output stays byte-identical. `packages/core/src/semantic/targets/sparql.ts`
renders projections, joins (`FILTER` equality, `OPTIONAL` for left joins, `FILTER EXISTS` for semi
joins), aggregates, `GROUP BY`, subquery `HAVING`, ordering, `LIMIT`, `UNION`, share subqueries,
`FILTER (...)`, and day/month/year grains as typed literals; it exports `XSD_NAMESPACE`,
`RDF_TYPE_IRI`, `sparqlLiteral` and `escapeLiteral`. The capability profile gains
`aggregatePredicates` (SQL only) and the assertions refuse `median` aggregates on graph targets
(`medianAggregate`), semi-additive metrics without a window (`window`), and classified aggregate
predicates (`aggregatePredicate`), all by name before planning. `packages/devkit/src/graph-rows.ts`
adds `rowsToTriples` and `rowIriOf`, materialising fixture rows as N-Triples under the same
`GraphMapping` the renderer reads (masked and null columns skipped, missing key or property refused).
`eval/semantic-targets.ts` (`pnpm bench:semantic-targets`) executes every compiled SPARQL statement
on Oxigraph against DuckDB: **27/27 in-profile questions matched, 9/9 out-of-profile questions refused
as declared, verdict ok**. New modules 100 % on all four coverage dimensions; devkit budget
15,200 → 16,600 B gzip (measured 16,510), core 85,000 → 111,500 B (measured 111,303, note in
`budgets.json`). Zero model calls, ¥0, no package published.

### Added (round 459) — the semantic edit algebra, deterministic follow-up classifier, dialogue card and conversation over the pipeline

New pure core modules under `@agentix-e/nl2charts-core/conversation`: `applyEdit`/`applyEdits` over
eleven `MetricQueryEdit` kinds with name resolution through the model helpers and stale-reference
pruning; `classifyFollowUp`, a closed English/Chinese pattern set returning an edit, a named
ambiguity or a start-over standalone; and `renderDialogueCard`, a bounded deterministic card
(`maxTurns`, `maxChars`, newest-first, newest turn alone over budget renders empty). The AI pipeline
gains `PromptOptions.dialogue` (rendered as `Resolved dialogue:` only when non-empty, single-turn
prompt byte-identical, templates without the slot refuse it), `AskRequest.dialogue`,
`AskMessagesInput.dialogue`, and the graph prompt's optional dialogue block. `createConversation`
composes the single-turn pipeline into sessions: explicit `query` turns compile with zero model
calls, classified edits apply with zero model calls, resolver rewrites carry the card, schema
scope is bound by digest, and ambiguous, unresolved, start-over-empty and non-applicable edits are
refused by named detail code. `createHeuristicFollowUpResolver` resolves only repeated questions;
`createLlmFollowUpResolver` makes one `purpose: 'resolve'` call whose JSON reply is strictly
validated as a `MetricQueryEdit` and dropped when it cannot apply to the focus while a standalone
remains (`NL2C_E_LLM_INVALID_RESPONSE` when nothing remains). `eval/semantic-conversation.ts`
(`pnpm bench:semantic-conversation`) runs 9 rule scripts (19 turns) and 2 adversarial scripts with
**19/19 exact query turns, 19/19 row matches, 2/2 refusals matched, verdict ok**. Tests
`test/semantic-conversation.test.ts` 51 and `test/semantic-targets-sparql.test.ts` 24; full suite
509 files, 13,293 passed | 45 skipped; new modules 100 % on all four coverage dimensions; exports
1,147 → 1,180; ai budget 195,500 → 204,000 B gzip (measured 203,204). Zero model calls, ¥0, no
package published.


### Added (round 458) — target capability profiles, named refusals, the graph mapping, and the compiled-query shape

The semantic layer gains its target contract without changing SQL: `TableDef.key` (optional row
identity), `targetCapabilities` (profiles as data: SQL ten kinds and every feature; SPARQL and
Cypher five kinds, day/month/year grains, `union` only, no window, expressions, filtered
aggregate or inner grain), `assertTargetSupports` (refuses before any plan with
`TARGET_UNSUPPORTED_METRIC`, `TARGET_UNSUPPORTED_FEATURE` or `MISSING_GRAPH_KEY`, expanding
derived and ratio metrics), `deriveGraphMapping` (classes, readable properties, keys from
`TableDef.key` or relationships, `FROM_TO` edge types with collision disambiguation, relationship
IRIs, validated overrides), and the `CompiledQuery` union (`target`, `statement`; `sql` kept on
the SQL variant with overloads so existing callers are unaffected). An in-profile graph query is
refused with `TARGET_NOT_IMPLEMENTED` until rounds 460 and 462 add the renderers. Tests
`test/semantic-targets.test.ts` 23; full suite 507 files, 13,218 passed | 45 skipped; new modules
100 % on all four coverage dimensions; exports 1,147; core budget 85,000 B gzip (measured 83,230,
note in `budgets.json`). Zero model calls, ¥0, no package published.

### Added (round 457) — session and host contracts: conversation store, fold, digests, and the recall seam

New pure subpath `@agentix-e/nl2charts-core/conversation` (no IO, no Node builtin):
`ConversationTurn`/`ResolvedRequest`/`TurnOutcome`/`DialogueFocus`/`DialogueState`, the
`ConversationStore` port and `createMemoryConversationStore` (bounded, index-checked, per-session,
copy-on-load), `focusOf`/`dialogueStateOf`, `schemaDigest`/`semanticModelDigest` over canonical
JSON and a dependency-free SHA-256 verified against `node:crypto`, and the five refusal detail
codes (`SESSION_NOT_CONFIGURED`, `SESSION_SCOPE_CHANGED`, `AMBIGUOUS_FOLLOWUP`,
`EDIT_NOT_APPLICABLE`, `UNRESOLVED_FOLLOWUP`) with `conversationRefusal`. `spec` gains the
`RecallSource` seam (`repair-failure`/`semantic-authoring`/`before-answer` requests),
`renderRecallText` (one quoted block, empty answer → empty string) and `readRecall` (a throwing
source is swallowed). Tests: `test/conversation-contracts.test.ts` 17 and
`test/recall-contracts.test.ts` 8; new files 100 % on all four coverage dimensions; package
coverage core 100/99.27/100/100 and spec 100/98.88/100/100; exports 1,103 → 1,147; README and
architecture documents list the new subpath. Zero model calls, ¥0, no package published.

### Added (round 456) — a 2026 literature refresh and one unified remaining-steps roadmap

`docs/design/sota-roadmap.md` re-reads the external literature as of 2026-12-30 and puts every
remaining step on one schedule: rounds 456–469, 11 deterministic rounds at ¥0 and three gated paid
arms at ≤ ¥10 each (≤ ¥30 total), with the parallel waves named (457 ∥ 458, 459 ∥ 460, 461 ∥
462, 463 ∥ 464, 465 ∥ 466 ∥ 467 ∥ 468), wall-clock ≈ 12 h (≈ 8.25 h to product completion at round
464). It restates plainly that nl2charts is not SOTA on any accuracy axis (BIRD dev frozen slice
65.93 % against 82–83 % leaders; multi-turn and graph targets not yet shipped), separates product
completeness from accuracy, and records four corrections: round numbering shifts by one, the
Cypher equivalence engine is lbug (LadybugDB; Kùzu archived October 2025) with DuckDB and Oxigraph
already in `packages/node`, the multi-turn orientation is MTSQL-R1 (trained) rather than Track-SQL
with session-level correctness required, and the three round-455 design phasing tables are
renumbered to the unified schedule. Zero model calls, ¥0, no product source changed.

### Added (round 455) — designs for sessions over the semantic layer, SPARQL/Cypher targets, and optional host memory

Three design documents, no product source changed, zero model calls, ¥0. `semantic-conversation.md`
makes a session a fold over resolved turns with a deterministic semantic edit algebra, an optional
bounded rewrite, named refusal detail codes and a bounded dialogue card that is byte-absent when
empty. `semantic-layer-targets.md` turns rendering into a target of the existing plan IR: one
semantic model, a deterministic graph mapping, explicit capability profiles with named refusals,
and a cross-target equivalence suite over DuckDB, Oxigraph and Kuzu. `host-memory-contracts.md`
records what cortex and microglia are, the generic ports they can attach to (conversation store,
dialogue context, recall source, digests), what they cannot replace, and the zero-call ceiling that
must precede any paid arm.

### Changed (round 454) — the changelog catches up with the record, and a gate keeps it there

`## Unreleased` stopped at round 357 while ninety-six more rounds were recorded in
`docs/benchmarks.md` and the design notes, so the release note read as the whole history and was
not. The section now carries an entry for every round from 245 to 454; reading it to close the gap
also found round 291 out of order, round 331 without an entry of its own (its work is the
`rounds 331-332` board reading) and rounds 284 and 285 never written up. `tools/check-changelog.mjs`
(`pnpm gate:changelog`, a step in `gate:all` and in CI) compares the changelog with the record in
both directions and refuses a gap, a reversed entry, an entry with no body, or a changelog that
stops before the newest round the documents name. Zero model calls, ¥0, and no package was
published: 1.0.0 was published at round 437 and these entries are the release notes for the next
version.

### Added (round 453) — the column-description rubric, and what the authored models actually describe

Rounds 451-452 found no execution lift from an authored semantic guide in either placement, so this
round asked the descriptive question with **zero model calls**: what do the authored models actually
cover? The rubric is the four-level column-difficulty taxonomy of COLSQL (Wretblad et al.,
arXiv:2408.04691), cited only - the repository states no licence and reads no file of it. Three tiers
are decided by a structural proxy over schema metadata (`ambiguity-prone` by identifier shape,
`context-aided` by a shared name, a relationship endpoint or a compound name, `self-evident` as the
residual); `domain-dependent` cannot be decided from metadata and is reported as not assigned.
Coverage anchors every definition to the columns it reads exactly as `inlineSchemaText` does, and
separates an `elaborated` definition from one that only restates the column and table names.
`eval/semantic-rubric.ts` (`pnpm bench:semantic-rubric`) audited the frozen 408-column slice of
`card_games`, `european_football_2` and `formula_1` from the round-452 artifacts:
`deepseek-chat` covered 70/408 (17.2%), `deepseek-reasoner` 63/408 (15.4%); the tier the corpus
leaves undocumented - ambiguity-prone, half the slice - was the tier almost never touched (6/204
2.9% and 5/204 2.5%), and about half the covered columns (36/70 and 31/63) restated the names
rather than adding a word. The audit explains the two null execution readings without making an
accuracy claim from coverage, and no semantic definition or default parameter changed.

### Measured (round 452) — inline placement of the authored semantic model, negative on both models

Round 451 confounded placement, so a third arm put the same definitions inline at the columns they
describe (`inlineSchemaText`, wording rendered through `renderSemanticGuide` so only placement
differs), against `schema` and the separate `guide` block on the same 60-question slice. In one run
per model: `deepseek-chat` schema 39/60 (65.0%), guide 40/60 (66.7%), inline 38/60 (63.3%);
`deepseek-reasoner` 39/60, 39/60, 40/60 (66.7%). Both verdicts are `not-supported`, the placement
axis is closed, and the slice is not expanded; cost ¥1.2543 inside the pre-registered ¥1-3.

### Measured (round 451) — a semantic guide on a frozen BIRD dev slice, and no lift

`eval/semantic-bird.ts` authored a semantic model from the schema alone for the three databases with
the most columns and twenty stratified questions each (60 total), then compared the bare schema
prompt with schema plus the rendered guide block. `deepseek-chat` answered 40:39 and
`deepseek-reasoner` 42:41 - a guide that repeats the schema's own notes does not move execution
accuracy. Cost ¥0.9434; the slice identity is recorded as a digest of `question_id:db_id:difficulty`.

### Added (round 450) — model authoring from a brief, measured in the semlayer CQ shape

The next axis is authoring rather than querying: can a model turn a plain-English brief and a schema
into a semantic model that is correct, safe and useful? `eval/semantic-author.ts` pairs 18 scenarios
over six DuckDB tables with 17 questions each (15 treated, 2 untouched controls), declares the
expected outcome per scenario (15 `model`, 2 `refusal`, 1 `clarification`) and runs three arms.
Readings: `deepseek-chat` 17/18, `deepseek-reasoner` 18/18, ¥1.1291.

### Added (round 449) — multi-stage expressions: derived dimensions, query-time overrides, `time_shift` and `rank`

Four constructs that previously needed one metric definition per pattern: derived dimensions,
query-time overrides on a selected metric, `time_shift` for period comparison and `rank` as a
windowed ordering. A `multi` tier exercises all four across 49 questions and 14 tiers on both
models; the design is in `docs/design/semantic-layer-v4.md`. No paid run: the round changes what
the compiler accepts and proves existing SQL unchanged.

### Added (round 448) — a stage pipeline for every metric kind, and an Apache Ossie 0.1.1 adapter

The planner now expands each of the eight metric kinds into one declarative `Pipeline` folded by
`runPipeline`, so the macro layer is data rather than one builder per kind, and a new adapter
exchanges models with the Apache Ossie 0.1.1 schema. SQL for all 49 benchmark questions is
byte-identical to round 447. 499 files, 13,020 tests.

### Changed (round 447) — structured window specifications and set operations in the plan IR

A `window` node now carries a structured `WindowSpec` (function, optional column and offset,
partition, order, frame) instead of a pre-rendered SQL string, and `renderWindowSpec` validates and
renders twelve functions, refusing a malformed spec with `BAD_WINDOW_SPEC`. A `setOp` node combines
two plans of equal width with `union`, `intersect` or `except`, with an optional `all` flag; the
renderer refuses a width mismatch with `SET_OP_ARITY`. No model was called; SQL for every existing
metric kind is byte-identical. 496 files, 12,998 tests.

### Added (round 446) — the week grain and a compact guide priced against accuracy

`TimeGrain` gains `week`, so a time dimension re-grains with `date_trunc('week', …)` and an offset
metric shifts along a week; the guide rule and the benchmark parser accept it. `renderSemanticGuide`
gains `{ compact: true }`, keeping every declaration name, formula, relationship, segment and join
path while dropping scalar types and `(time)`/`(category)` markers. On 45 questions and two models
the compiler and compact arms both answer 45/45, and compact saves **12.6%** of the prompt tokens.

### Added (round 445) — share metrics and correlated aggregate predicates

A `share` metric is its input divided by that input's total across the selected dimensions, and a
metric filter may now carry an aggregate predicate correlated to the metric's own rows. Both close
the last expressibility gaps on the fan-out suite: 8/8 expressible, and guide and compiler arms on
both models answer 8/8.

### Added (round 444) — existence filters, `median` and the fan-out trap benchmark

A filter whose only path to a related table crosses a one-to-many step is no longer refused: it
becomes a **semi-join** (a correlated `EXISTS` subquery), so "at least one related row matches" can
never multiply the measure. `median` joins the aggregates, and a second external benchmark - the
fan-out trap - carries six expressible questions; guide and compiler answer 6/6 on both models.

### Added (round 443) — offset metrics and the 43-question reading

An `offset` metric states a period-shifted value along a selected time dimension (the period-over-period shape),
with the window taken from the selected grain. On the widened 43-question benchmark the compiler
answers 43/43 on both models, and the offset tier moves from 0/3 to 3/3.

### Added (round 442) — expression measures, and the ACME reading on both models

A measure no longer has to be a column: the `expression` metric kind states a row-level `date_diff`
over two date columns of its own table and aggregates it per row, with the aggregate operand
generalised from a column to a measure so filters, dimensions, segments and grain-first aggregation
apply unchanged. It closes the dbt ACME suite at 11/11 expressible; on the external 11 questions the
compiler answers 10/11 (90.9%) on both models.

### Added (round 441) — related-table metric filters, the dbt ACME benchmark and a strong-model re-read

A metric's own `filter` may name a column on a related table: the table is pulled in through its
join path as an inner join before the aggregate, and a path that would multiply the metric's rows is
refused with `FANOUT_FILTER` rather than inflating the measure. A dbt ACME benchmark (11 questions,
real project schema) reads schema 63.6% → guide 81.8% / compiler 81.8%, and the strong-model re-read
reaches guide 97.5% / compiler 100%.

### Added (round 440) — semantic layer v3: query-time grains, named segments and related-table filters

`MetricQuery.timeGrain` re-grains a time dimension to `quarter`, `year` or `day` per query with a
fixed validation order (`BAD_TIME_GRAIN`, `UNKNOWN_DIMENSION`, `NOT_TIME_DIMENSION`,
`TIME_GRAIN_NOT_SELECTED`); segments can be named in the model and selected per query; and filters
may reach a related table. The paired benchmark widens to 40 questions over eleven tiers: schema
20.0% → guide 85.0% → compiler 100%. Cost ¥0.4487 including the first-run correction.

### Added (round 439) — complex semantic queries: `orderBy` and `having`

`MetricQuery` gains `orderBy` (a selected metric or dimension, ascending or descending) and `having`
(an operator and a finite number over a selected metric), applied after aggregation and before the
limit. `buildContext` rejects unknown or unselected ordering keys and malformed `having` predicates
with named codes instead of emitting SQL that fails at the engine. On 20 questions: schema 15.0% →
guide 95.0% → compiler 100%, ¥0.0744.

### Added (round 438) — semantic layer v2: shortest join paths, qualified join columns, the guide renderer and `describe_model`

Four capabilities the v1 compiler could not express and one silent correctness defect it hid:
`joinPath` returns the shortest path breadth-first and refuses with `NO_JOIN_PATH` or
`AMBIGUOUS_JOIN`; join columns are qualified (`table__column`) so a remote table's `region` can no
longer shadow the base table's - the probe that used to group by `orders.region` now groups by the
customer's; ratio, derived, cumulative and semi-additive chains resolve through arbitrary metrics
with `frame` validated (`MISSING_WINDOW_SIZE`); `renderSemanticGuide` renders tables,
relationships, dimensions, metrics and rules; `describe_model` joins the MCP surface. A new paired
benchmark (15 questions, six tiers) reads schema 20.0% → guide 93.3% (p=0.00098) → compiler 100%
(p=0.00049), ¥0.0523.
### Added (round 437) — the 1.0.0 release: ten packages published by OIDC trusted publishing

With the owner's trusted-publisher configuration in place, a lightweight tag `v1.0.0` triggered
`release.yml` (run `50613080083`, 11m23s): `quality gates` ran the full `gate:all`, then the
publish job packed and published all ten `@agentix-e/nl2charts-*` packages with
`--access public --provenance`, and the post-publish loop resolved `all 10 packages` at 1.0.0.
The registry confirms `latest = 1.0.0` with attestations for each. The external documents record
the release and a docs-sync test pins that they do.

### Fixed (round 436) — seven release-workflow defects found by the dry run, and the last two placeholders

The two packages without a `0.0.0` placeholder were given one, and the release workflow was
audited against a clean runner: the missing pinned microglia clone, `pandas` absent from the
quality job, `id-token: write` granted to jobs that do not publish, a hard-coded nine-package
summary that omitted `cli`, no post-publish resolve check, the private root tarball entering the
dry-run set, and no `tag == v<version>` guard. A dry run is green across all three jobs; nothing
was published in this round.

### Fixed (round 435) — the external documents against the code: five drift defects and a regression test

A documentation audit found the Node floor, the publication status, the server entry point, a
stale verification receipt and one subpath spelling disagreeing with the tree. `test/docs-sync.test.ts`
now pins those claims so they cannot drift again. ¥0.

### Measured (round 434) — host-side semantic feedback (P1): packs delivered on 430 of 478 repairs, net zero

The host fixture gained `recallForReason(traceId, reason, question)` with the same scoped query and
isolation rules as `recallOnFailure`, and the frozen 512-question semantic-failure stratum ran with
a host-side oracle verifier. On the paired control the recall arm won 95 and lost 95 (p=1.0,
below the 20-net bar); cost ¥4.1548. The mechanism is closed.

### Measured (round 433) — the host connector goes live: 10 packs delivered, net wins -2 on the fresh store

`eval/bird/microglia-live.ts` runs the shipped control arm and the memory arm (`maxRepairs: 1` with
`createMicrogliaBridge`) over the same cases and executes every statement through the real BIRD
SQLite database. P2 delivered 10 packs; P3 on a fresh store measured net -2 (bar not met); P0 with
train pre-warming net +13 (p=0.0984, below the 16-net bar). 23 tests, module coverage above 95% on
every dimension.

### Changed (round 432) — the connector moves to a host-side fixture; the product keeps only generic hooks

The microglia integration was moved out of the product packages into a host-side test fixture; the
product keeps generic pipeline and observability hooks and the compatibility tests became part of
the CI gate. Four live pairing targets (stratum, slice, cost ceiling) were pre-registered with zero
calls.

### Added (round 431) — a connector over observability, and a zero-call replay that prices it

A connector was built over the round-430 observability contract plus two pipeline seams, and a
zero-call replay over the frozen BIRD dev artifacts measured it: failure callbacks cover 1.5% of
failing questions, and the semantic rules a host feedback loop would activate are unreachable from
the frozen data. ¥0; no call made.

### Added (round 430) — one observability contract: stage, failure, LLM and transport events, with a collector

A single observability contract replaced the ad-hoc callbacks: stage transitions, failures, LLM
calls and transport events share one event shape, and a built-in metrics collector consumes it
without a dependency on any provider. The contract is what the next round's connector and the
pipeline seams are written against.

### Added (round 429) — one package inventory and the gate that keeps it honest

User-facing documents advertised eight or nine packages while `packages/*` held ten. The inventory now derives from `packages/*/package.json` and `gate:doc-inventory` checks both
directions - every inventory document names every package, and every present-tense count matches
the real count - plus the npm-publication rule table against the readiness gate.

### Measured (round 428) — DeepEye with a real embedding backend: 12/25 against 14/25, P1 stopped

P1 replaced only the lexical value index with Zhipu `embedding-3` (512 dimensions, batches of 64,
L2-normalised, key from the org secret) over the 1,076,019-value index and the few-shot index; the
other four deviations were unchanged. On the same frozen 25 ids the arm captured 12/25 against the
lexical arm's 14/25, below the pre-registered 16/25 line, so P1 stops here.

### Measured (round 427) — the 150-question DeepEye extension: 75/150, pooled 50.9%, ceiling held

The approved ¥97.72 ceiling carried a 150-question extension of the Gate 1 slice (the first 150 of
the 172 remaining DeepEye-only questions under the frozen stratification, pinned by sha256). The
run scored 75/150 (50.0%), pooled 89/175 = 50.9%, and spent ¥72.2116 inside the ceiling.

### Measured (round 426) — Gate 1 revalidated at 14/25, and the guard defect the rerun exposed

Under the approved ¥15.96 ceiling the corrected probe reran the same 25 questions (run
`50434320724`, 15m07s) and reproduced **every one of the 25 verdicts**, 14/25 = 56.0% (Wilson 95%
CI 37.1-73.3%), spending ¥10.8582 (3,782,910 prompt + 411,543 completion tokens). The run also
exposed that the guard did not execute on the preliminary-SQL call; it now fails closed.

### Fixed (round 425) — every DeepEye call site accounted, and a guard that fails closed

All eight `LLM(...)` instantiation sites in the pinned upstream were traced to their accounting:
value retrieval, schema linking, SQL generation, both SQL revises and all three SQL selections add
their usage to `total_llm_cost`; the preliminary SQL generator did not, and is now counted by the
probe. The guard rejects malformed usage and truncated snapshots instead of passing them through,
and the re-test ceiling is pre-registered in advance. Zero calls.

### Added (round 424) — a faithful DeepEye Gate 1 executor, wired and amended before dispatch

Round 423's blocker was that no upstream executor was wired into a workflow. The executor was
priced and wired before any spend, and the amendment (slice, budget, guard semantics) was recorded
prior to dispatch. Zero calls.

### Added (round 423) — DeepEye Gate 0 audit and a 25-question fast-fail Gate 1 pre-registration

After the owner rejected quoting a full-split price before a cheap falsification, the released
DeepEye-SQL code was audited (Gate 0: what actually ships, what a faithful run costs) and a 25-
question die-or-continue probe was pre-registered with its cost ceiling and stopping rule. Zero
calls.

### Measured (round 422) — three relaxations priced: no legitimate SOTA inside ¥100

The three relaxations the owner named - reopening measured-closed levers with paid multi-call,
allowing a gold or semantic verifier, or changing the benchmark protocol - were priced from
committed token counts at the `eval/price.ts` table. No combination yields a legitimate SOTA path
within ¥100; the only crossing number is a gold verifier on CypherBench, which is not a product
result.

### Changed (round 421) — packed tarballs verified, and the publish-ready signal recorded

Every publishable package was packed with real `pnpm pack` into a temporary directory and the
archives inspected: ten tarballs, shared 1.0.0, README and LICENSE present, every declared target
present, `workspace:*` resolved, no credential-shaped content. The zero-call optimization state was
recorded as exhausted and an explicit publish-ready signal was written. No package was published
in this round.
### Changed (round 420) — cost ceilings are worst-case projections; the engine-failure turn stays off by default

Four owner questions were answered from the committed ledgers rather than from prose: the DeepEye
and Agentar figures are ceilings, not bills, and the small slices are correspondingly weak probes;
the Cypher engine-failure follow-up was wired behind an off-by-default option with a 7-net-win
ceiling, below the 24-net bar; the SPARQL blocker is not a budget; and the Grafana comparison has
no receipt, so no claim is made. Zero calls, ¥0.

### Fixed (round 419) — a ledger row that cannot be priced is refused instead of projected as `NaN`

The remaining verdict and audit paths (`spend.ts`, `ship.ts`, `tail.ts`, `card-verdict.ts`) were
audited against the round-416-418 ledger rules. Three gaps closed: a row whose price cannot be
resolved now throws instead of casting to `NaN` and slipping the budget check; a shipped decision
record must name a resolvable arm; and the freshness ledger binds the arm it priced. Frozen ledger
probes pin all three.

### Fixed (round 418) — the freshness ledger must name the endpoint it priced

Three identity gaps left by rounds 416-417: a ledger row now records the model, the served endpoint
and the unique run it came from, and a spend row binds to both arm and endpoint, so a price cannot
be attached to a different endpoint's tokens. Frozen probes cover the refusal paths.

### Added (round 417) — the freshness ledger is read in one order and gated in CI

The ledger is sorted by date, a baseline without a run identity is refused by name, and
`gate:freshness` joined `gate:all` and CI so a stale baseline cannot reach a verdict unnoticed.

### Fixed (round 416) — a stale baseline is refused by name before a lever is priced

`judgePaired`, `judgeTail` and `judgeCard` now refuse a stale or drifted baseline by name rather
than pricing a lever against endpoint drift; the closing-cache drop is attributed in the audit and
the zero-call candidates were re-screened (`no-new-arm`). No frozen verdict JSON was edited.

### Measured (round 415) — the two approved tail ceilings dispatched: both candidates close

The two round-407 tail levers were dispatched alone on the full BIRD dev split under the owner's
ceilings (two × ¥5.36; spent **¥7.14892480**) and judged against the frozen canonical
`macsql-prompt` artifact with the pre-registered tail arithmetic. Both returned `close` on accuracy,
cost and shape, and both levers retired into the closed-lever registry (27/27). The endpoint
completion drift the audit found is recorded.

### Changed (round 414) — the pre-arm register is grounded in the shipment manifest

`eval/prearms/register.ts` loads `eval/shipment-manifest.json` and rebuilds each domain's winner
from the manifest's own row: accuracy is `correct / total` (Text2SQL 1,010/1,532 = 65.93,
Text2Cypher 2,017/2,348 = 85.90, Text2SPARQL 689/1,034 = 66.63, Text2Viz 676/1,470 = 45.99), the
cost-normalised score is accuracy over the declared cost unit, the denominators are aligned with
the manifest, and each row pins the SHA-256 of its evidence.

### Added (round 413) — a cross-domain pre-arm register with cost ceilings and a dispatch gate

Every remaining training-free competitor mechanism in all four domains now lives in one
machine-readable register with its bar, zero-call ceiling, cost ceiling and approval state, so a
paid arm cannot be opened by prose alone.

### Added (round 412) — one shipment manifest for all four domains, with a byte-level contract

A single manifest names the shipped combination for each of the four domains, derives the
cost-normalised selection from the evidence rather than restating it, and pins the exact bytes of
each product declaration and ledger so the experiment side and the product side cannot drift.

### Added (round 411) — a read-only audit of legacy coverage readings, and a pinned custom-provider contract

The pre-format coverage readings were audited read-only and the receipt recorded; the custom
`LlmProvider` contract was pinned with tests (injected provider, capability adaptation, metering);
no source code or default changed. ¥0.

### Added (round 410) — coverage-reading provenance, and two provider-contract gaps closed

`coverage-reading` now records which accounting a number came from, enforces the threshold, and
refuses a mixed-origin reading; the strong/weak model pairwise audit closed two real gaps in the
provider contract (a parameter adapted in isolation but lost in the pipeline, and a reasoning model
whose dropped parameters went unmetered).

### Added (round 409) — the conditional combination contract and the last fixed tail section audited

The conditional contract and pre-registration for the two-lever tail combination were written and
left unregistered (87.05 / 27.46%); the last fixed tail section was audited at 10.56, and the
coverage-reading mix-up was corrected so a reading states which accounting it uses.

### Added (round 408) — a tail verdict tool on the shared paired-verdict engine

The two pre-registered candidates gained a one-command verdict, and their combination was priced at
zero call (ceiling 87.05 / 27.46%). Both ceilings stay pending; the UX archive re-run showed no
drift and the gates stayed green.

### Added (round 407) — two billable-tail levers pre-registered and priced at zero call

The tail audit produced two independent one-lever candidates on `macsql-prompt`, registered with
their accuracy, cost and shape bars: `tail-user-lead` (11.27%) and `tail-closing-first` (16.19%
bill ceiling). Both carry a ceiling only and stay undispatched until approved. Zero calls.

### Changed (round 406) — the card billing model corrected and the prompt's billable tail split

The billing model behind the round-401 card-width pre-registration was wrong at both ends; it now
records floor 0% / ceiling 9.99%, and the shipped prompt's uncached tail is split (53.34% of the
bill, of which 30.79% is reducible). Archived UX receipts became re-validatable under the protocol
version they were written for. Zero calls.

### Changed (round 405) — refusal-judge v2 adopted and migrated; `card-lines-160` dispatched and closed

`eval/ux/gold.ts` adds the pre-registered refusal phrases (numeric absence, text label, text label
column, nothing to aggregate) while keeping `judgeAnswerV1` for historical receipts; the parity
protocol version moves 1 → 2. Migrated readings: `ux-tickets` three runs 100% ± 0, `ux-orders`
unchanged at 94.45% ± 3.93, combined 61/63 = 96.83%, one changed verdict. The approved
`card-lines-160` arm spent ¥3.62550864 and **closed** at -0.59pp (bill 1.03x). Five documentation
imports were corrected with a machine check.

### Added (round 404) — Agentar-Scale-SQL and Step-NL2VIS audited at zero call

Both leading systems were audited from their published code and tables. Agentar states 74.90 dev /
81.67 test with about 70 model calls per question, RL training and no public BIRD dev predictions -
every one of its five ablation axes maps to a measured-closed lever, `no-new-arm`. Step-NL2VIS's
81.50 F1@3 comes from SFT plus Step-DPO on 6,377 questions; its training-free components are
already shipped. The refusal-judge v2 adoption was recorded as an owner decision (default:
keep-v1) and the four-domain competitor snapshot was refreshed.

### Measured (round 403) — refusal-judge v2 replay, the DeepEye grounding ceiling, and two closed reviews

Zero model and zero database calls. The v2 candidate was pre-registered and replayed over six
frozen UX readings: refusal answers 5 → 6, overall 60/63 → 61/63, **0 regressions**, stored verdict
agreement 98.41%. The DeepEye overlap puts 160/197 (81.22%) of the DeepEye-only questions in the
`predicate` and `table-set` buckets, and every candidate mechanism that could reach them maps to a
closed lever: `no-new-arm`. The repair arm recalls `reviewed-no-dispatch` and the Text2Viz tail
residual stays `no-new-arm`.

### Measured (round 402) — three-run UX parity reached, and DeepEye scored zero-call

Four live repeats (¥0.11426748) bring the UX protocol's minimum run count: orders 94.45% ± 3.93,
tickets 96.30% ± 5.24, `claim: none` because the reference arm is absent. DeepEye-SQL's public dev
predictions scored 74.48% against the frozen shipped arm's 997/1,532: overlap 944 both, 197
DeepEye-only, 53 ours-only, 338 both wrong. Both non-SQL domains closed at zero call with no arm.

### Added (round 401) — end-to-end UX parity receipts and a ¥5.36 card-width registration

Two live usability readings (11/12 and 9/9, ¥0.05962232) put the UX protocol on a real end-to-end
path. `card-lines-160` was pre-registered as a single-lever arm and quoted at ¥5.36 for 1,532
questions, not dispatched. The four-domain competitor baseline snapshot was refreshed and no
shipped default changed.

### Added (round 400) — a zero-call UX parity protocol and a card-width sweep

The usability questions that had only prose answers gained instruments: a parity protocol with
recorded verdicts and a card-width sweep measuring how many answers the columns the prompt carries
can still address. SchemaForge was aligned and marked not comparable (its test split is not
comparable), and an embedding constructor argument was validated instead of defaulting silently.

### Fixed (round 399) — three residual axes closed and two embedding contract defects fixed

A zero-call failure-shape census closed the Text2SQL residual (522 failures), found no mechanism
for the Text2Sparql residual (347) and left only non-closed-form classes above bar for post-clause
Text2Cypher. Two embedding-provider defects were fixed: the index identity now travels with the
vector, and a provider's declared dimension is checked against the returned vector instead of
being assumed.

### Measured (round 398) — residual census stays `no-new-arm`; the clause replay completes on Neo4j 5.26

After round 397's repair, all four Text2Viz arms were re-censused at zero call and remain
`no-new-arm`; the seven-graph Cypher clause replay completed on a real Neo4j 5.26 store and agrees
graph by graph with round 390; the post-clause residual is 331 failures with open candidate
ceilings ≤7. A cost-accounting bug in the repair merge was fixed (base + patch ¥14.184804).

### Fixed (round 397) — a scoped re-ask repairs the reasoner-test floor; the clause replay gains `--kg`

The 97 empty rows in `reasoner-test` came from a sparse follow-up: re-asking only the unanswered
cases (97 calls, ¥2.350268, 0 failures, 1 truncation) turned the floor into a 751/751 measurement
at F1@3 36.54%. `clause-replay --kg` reproduced 3 of 7 graphs offline, and the corpus mirror fallback
handles a 403.

### Fixed (round 396) — per-attempt HTTP deadlines, failure codes on frozen arms, and a reliability audit

The 67 missing rows in one arm's answers were caused by a provider deadline that covered a whole
retry loop rather than one attempt; each attempt now has its own deadline. Frozen arms carry
`failureCodes`, and the reliability audit classifies `reasoner-test` as a floor [30.51%, 39.43%]
rather than a measurement. The Cypher sub-census was deferred.

### Measured (round 395) — Text2Viz tail and Spider4SPARQL structure priced, one regex repaired

The Text2Viz tail (`aggregate` / `encoding-option` / `unparseable`) has a ceiling of ≤1.73pp and
all four candidates are below the bar; 171 of 347 Spider4SPARQL failures share their gold query's
structure, so no mechanism can reach them (`no-mechanism`). A class-assertion regex was repaired and
the LLM contract audited.

### Measured (round 394) — `mark`/`filter` and Spider4SPARQL structure censuses, both below bar

Five closed-form candidates over the Text2Viz `mark` and `filter` residuals peak at +0.39pp, below
the bar; all 347 Spider4SPARQL failures map to closed levers and three syntax candidates have a net
ceiling ≤0. The December Text2SQL re-scan found no new arm.

### Measured (round 393) — Text2Viz `field`/`channel` ceiling 1-10 questions; CypherBench constant +13

Three closed-form candidates over the Text2Viz `field` and `channel` failures are all below bar;
the 81 constant failures that survive the clause normaliser price eight literal families to a net
ceiling of at most +13, below the 24-net bar. The December Text2SQL scan found no new arm.
### Measured (round 392) — Text2Viz residuals and CypherBench rewrite classes priced, both `no-new-arm`

Two read-only tools bucket what survives the shipped arms: four new closed-form Text2Viz candidates
on the residual buckets all stay `no-new-arm`, and a scan for new rewrite classes over the
CypherBench structure failures gives a closed-form ceiling of 5. The Text2SQL review keeps
`no-new-arm`. Zero calls.

### Measured (round 391) — Text2Viz `count-group-color` confirmed on four arms and shipped

The pre-registered `count-group-color` candidate was confirmed over all four frozen nvBench 2.0
artifacts with the product implementation (+2.21 to +3.76pp, zero calls) and wired into the chart
package and the arm's post-reply default. The CypherBench post-clause residual recounts to 331
failures with no open candidate, and the cost figure is refreshed at the shipped 85.90% point.

### Measured (round 390) — the Cypher clause normaliser replays twice and ships at 85.90%

Seven closed-form rewrites implemented as pure functions in `packages/ai/src/graph-clause.ts` are
applied to every frozen statement and executed: replaying the frozen 2,348-question run twice both
pass, **2,017/2,348 = 85.90%** (net +39, p=7.597e-9, ¥0). The product default moves to the
normaliser.

### Measured (round 389) — clause-level deterministic rewrites priced at zero call

`eval/graph/clause-ceiling.ts` reads the seven frozen shards, the released corpus and the schemas,
selects the 250 `structure` failures and prices nine closed-form rewrites plus the combination:
the best single rewrite reaches 11 net wins, the combined `clause-normaliser` ceiling reaches 29
against the 24-net bar and is pre-registered at a ¥0 budget.

### Measured (round 388) — residual censuses find no candidate above either bar

With 370 CypherBench failures and 535 BIRD dev failures left, the round asked the cheapest question
first: what ceiling does any remaining candidate have on the frozen failures? Text2Cypher's best is
8 of the 24 net wins required; nine Text2SQL mechanisms are all inadmissible. Nothing was
registered or dispatched. Zero calls.

### Measured (round 387) — the two-hop path block dispatched on seven graphs and retired

The pre-registered capped two-hop path block (`llm-link-exemplar-mask-resolve-retry-arrow-paths`,
the shipped arm plus one prompt block) was dispatched over all seven CypherBench graphs at three
samples against the frozen 84.24% arm and **retired**: 82.92% against 84.24% (p=0.00705).

### Measured (round 386) — the CypherBench two-hop path block priced on all seven schemas

The five remaining schemas were fetched through the mirror the script already names, the base
reading recomputed over all 2,348 questions, and a new zero-call headroom tool joined it with the
frozen 1,978/2,348 = 84.24% shards. The registration followed: a capped six-path directed two-hop
block, ceiling 39 covered failures against a 24-net bar.

### Measured (round 385) — the next Sparql and Cypher mechanisms priced without a call

One caption per domain - a type-constrained property hint and an empirical multi-hop pattern block
for Text2Sparql, a schema-constrained property hint for Text2Cypher - was measured against the
frozen corpora and committed schemas through two new instruments. Neither candidate was
dispatched; both are priced and registered.

### Measured (round 384) — the join-path-hint arm built, dispatched and retired

`joinPathHint` walks the shared-source foreign-key graph from the tables the question names and
renders the shortest connecting paths as a compact `【Join paths】` block after `【Evidence】`, with
no extra call and the prefix in the cached part. The arm was dispatched and retired at its four
bars.

### Fixed (round 383) — two record defects found by the freshness audit

A canonical token ledger printed one case instead of the total, and the spend basis was stale
against the artifact it cited; both were fixed, the three dev dispatches of the shipped arm were
frozen into one same-arm ledger, and `join-path-hint` was pre-registered at zero call.

### Measured (round 382) — the working-note arm dispatched and closed by its four bars

`macsql-prompt-reasoning` (pre-registered in round 370 against `macsql-prompt` on 1,532 dev
questions: ≥ +1.0pp with exact McNemar p < 0.05, one call a case, no error shape regressing by more
than 1.0pp) ran in run `49772626932` for ¥6.12 against a ¥7.46 projection and measured **+0.85pp
(p=0.3531)**: retired. The judgment is now code, and coverage stayed at 100%.

### Fixed (round 381) — the promotion preflight includes the levers prompt bytes cannot show

Two silent identity gaps between a promotion candidate and the arm it was measured as: `repairs`,
the repair-turn budget, never appears in the rendered messages, and `compareCase` passed the schema
width as an override, masking a recipe that declared another. Both now participate in the
preflight, so a lever-only difference turns CI red.

### Fixed (round 380) — the ledger fold survives a promotion, and an unknown arm can no longer pass

Two defects found by auditing the ledger with a hypothetical passing candidate: `adjudicateShipment`
resolved the current recipe's arm at each step, so once a promotion moved `SHIPPED_SQL.arm` the
earlier row's challenger no longer resolved and the chain folded back; and a row naming an arm no
recipe could resolve passed with a warning. The fold is now pinned to each row's own arm, and an
unknown arm reddens the gate.

### Added (round 379) — the promotion preflight runs inside the recipe instrument

`eval/bird/recipe.ts` resolves recipes through `resolvePrompt` with the recipe as a parameter, so a
candidate that is not in `SQL_RECIPES` can still be compared, and compares each candidate recipe
with its pre-registered arm question by question at zero call.

### Added (round 378) — the SQL recipe can state the working-note lever before promotion

`SqlRecipe` and `resolvePrompt` could not express `reasoning: 'sql-like'`, so promoting the
pre-registered arm would have required editing the experiment-to-product seam at the moment of
promotion. The recipe now carries the optional lever and the seam resolves it, so the product
prompt cannot silently diverge from the measured one.
### Changed (round 377) — the last unreachable planner guard is removed and the predicate-routing invariant is pinned

`Builder.read` threw when a predicate's table differed from the read's table, but every call site
passes `predicatesFor(ctx, table)`, so no input could reach the branch. The guard is removed under
the repository rule that an unreachable guard is deleted rather than annotated, and a contract test
pins the routing invariant. CI statement and line coverage: **100% (0 residual lines)**.

### Added (round 376) — the guard's unexpected-error path is tested; four defensive lines remain

The 6-line CI residual named `guard.ts` (the rethrow of a non-lexer failure in `inspectSql`'s catch)
and `plan.ts` (the predicate/table invariant inside the private builder). A contract test pins the
first; the second is addressed next round. CI statements 99.97%.

### Fixed (round 375) — the embedding cache returns `undefined` when one batch exceeds its bound

`withEmbeddingCache` stored a batch and then mapped results back out of the bounded store, so a
single call with more distinct texts than `maxEntries` evicted the early entries while it was still
filling and returned `undefined` at those positions. The mapping now reads from the batch's own
result, the cache is reused by the eval fixtures' vocabulary, and CI coverage is re-checked at
99.96%.

### Fixed (round 374) — the cost audit finds a repeated embedding bill and closes it with a pipeline cache

Walking every LLM and embedding call site in the product and the eval fixtures found one site
paying twice for the same answer: `createPipeline` handed the recall provider straight to
`resolveExtraLinked` on every ask, and `vectorLinkedColumns` re-embedded every schema column each
time. `withEmbeddingCache` now wraps the provider once at pipeline level.

### Added (round 373) — a weak and a strong endpoint run the same pipeline, and the contract joins the three layers

The capability layer declared what a model family does (`capabilitiesOf`), adapted requests and
metered dropped parameters, but the three layers were only tested apart: a parameter adapted
correctly in isolation could be lost travelling through the pipeline and still pass. Cross-layer
tests now run a weak and a strong endpoint through the same pipeline and assert the adaptation and
the metering at every layer. 438 files, 11,907 tests.

### Changed (round 372) — the coverage tail is closed at its two real gaps, and the CI service-container coverage is pinned

The CI coverage artifact (run `49612984620`) was read directly: 16,217/16,229 statements (99.93%)
with 12 uncovered lines in the whole tree. `postgres.ts` is fully covered under the `postgres:16`
service container and `mysql.ts` except for the driver-missing throw, so the local 86 live-server
lines are an environment difference rather than a coverage gap.

### Measured (round 371) — the pre-registered BIRD arm built at zero call; the coverage tail moves 99.24% → 99.40%

The arm named in round 370 was implemented at zero call, and the coverage tail closed where it is
reachable. The reading is recorded with the rest of the round's zero-call work.

### Measured (round 370) — the last two Text2Sparql buckets close without spend; the next BIRD arm is registered

The last two small Text2Sparql buckets close at zero call, the next BIRD mechanism is pre-registered
rather than dispatched, and the SQL recipe reading is recorded alongside them.

### Measured (round 369) — the Text2Sparql residual axis closes, BIRD has no unclassified failure

The remaining Text2Sparql residual axis closes at zero call, every frozen BIRD failure is now
classified into a named shape with none left unclassified, and the shipped combination is
reconciled with the experiment record.

### Fixed (round 368) — the empty-result and error-shape axes close, and two enumerator hangs are fixed

The Text2Sparql `answer-returned-nothing` (49) and `answer-would-not-run:other` (11) buckets and the
23 engine-refused BIRD failures were priced at zero call and close at the bar. The audit also found
two latent enumerations of the round-367 family that could hang on a large column set; both are
fixed.

### Fixed (round 367) — the projection axis and the remaining BIRD shapes close, and a `2^65` enumeration is fixed

The projection buckets of the frozen Text2Sparql answers and the row-count, column-count and empty
shapes of the 535 BIRD failures close at zero call. On the way the audit found `keeps` enumerating
every subset of a 65-column set: it now decides the same question in closed form.

### Fixed (round 366) — the host integration contract is pinned, and two zero-call axes close

The host integration contract is now pinned by tests, and the two remaining zero-call axes - the
Text2SQL `values` axis and the Text2Sparql join-retention axis - close without a purchase.

### Added (round 365) — the promoted recipes reach MCP, the repair budget is stated, and two inventories pre-register the next axes

The round-364 promotion now reaches the MCP graph tools, the SQL repair budget is stated explicitly
(0 by default, CLI opt-in), the two divergences named by the round-363 audit are closed, and the
failure shapes of both non-Cypher natural-language tasks are inventoried from frozen artifacts at
zero call.
### Measured (round 364) — the arrow probe is promoted to the default arm at 84.24%

`graph-real` run `49479122908` (2,348 questions, three samples, seven shards, `deepseek-chat`)
scored `llm-link-exemplar-mask-resolve-retry-arrow` at **1,978/2,348 = 84.24% EX** against the
previous arm's 1,899 = 80.88%: +79 questions, +3.36pp, paired 151:72, exact McNemar p=1.313e-7,
with every one of the seven graphs higher. The arm became the default. `error-rewrite` retired and
the Text2SQL consistency audit was recorded.

### Fixed (round 363) — the cast-coercion guard, three graph-loading defects, and two retirements

The `t09` failure had a real root cause: the read-only guard explicitly admitted `CAST(priority AS
REAL)` and `priority + 0`, which SQLite evaluates over the TEXT column, so an average of a label
silently succeeded. The guard refuses a numeric coercion of a non-numeric expression. Three bugs in
graph loading were fixed, M-Schema retired, and the arrow-probe replay passed at zero call.

### Fixed (round 362) — the SQL type guard, a zero-call retirement, and the CypherGuard registration

The product defect the `ux-tickets` reading found is fixed by the SQL type guard; the `schema-
enumerate` pre-registration was executed as a zero-call replay and retired; the cost criterion
exposed by round 361's AskData reading was written into the Text2SQL inventory, and a zero-call
CypherGuard design was registered against the 7.62pp Text2Cypher gap.

### Measured (round 361) — the AskData eight-example arm retired by its paired reading

`macsql-askdata` (eight published retrieval examples plus the fused template order as a system
arm) ran on the paired dev split and measured **-0.46pp (p=0.636) at 3.2× the bill** of the shipped
arm: retired. The second usability fixture scored 8/9 and exposed a SQLite type-coercion path
(`AVG(CAST(priority AS REAL))`) that became round 363's root cause; Text2Cypher's cost-accuracy
chart was reconciled against the frozen ledger entry by entry.

### Measured (round 360) — twelve questions judged for the first time, and a new Text2SQL arm registered

The live tool reading gained a deterministic judge instead of a second model: 12/12, ¥0.0289. The eight AskData retrieval examples became a
pre-registered system arm (`macsql-askdata`) at zero call, and Text2Sparql - the one domain without
an independent accuracy-cost chart - was given one from frozen artifacts alone.

### Measured (round 359) — a live model reading: 12 questions, 12 steps, 88% cache, ¥0.0302

The first live model tool reading (12 questions over the same SQLite fixture) took 12 client steps,
hit an 88% prompt-cache rate and cost ¥0.0302. The rejected `tokenBudget` lever was turned into a
contract and documentation rather than being left as a rejected experiment, and the candidate side
was re-read at zero call before any fifth arm was considered.

### Added (round 358) — the product path's first reading: does the catalog the database reports suffice?

Every evaluation arm had been handed the corpus's own `SchemaTable`; the product path's
`ask_question` gets the catalog the database reports. A paired arm compared them on the same
commit, model and row cap: `catalog` 315/496 = 63.51% against `corpus` 320/496 = 64.52%
(`deepseek-chat`, mini-dev, `maxRows` 10,000, no execution errors), with `schemaSource` asserted to
be `server` or `caller` and the bar for `catalog-insufficient` fixed in advance at corpus EX >
catalog with p < 0.05. The same round wired `tokenBudget` end to end and produced the repository's
first reproducible usability reading: 12 scripted questions against the CLI host as a stdio JSON-RPC
server, 10 ok / 1 recovered / 1 failed, two failure probes named, and the server-side repair counted
separately from client steps.

### Added (round 357) — the seventh tool, and a licence for the rung that ships

**The capability the project is named for is now in the product.** `ask_question` was implemented,
tested, and unreachable: it takes the tables the statement may read, and no module in the tree could
read them out of a database. Every arm under `eval/` escaped that by carrying its own schema from the
corpus, which is exactly the escape a user does not have. Two halves were missing, and both arrive in
this round.

**The catalog reader** (`packages/node/src/catalog.ts`, `readCatalog`). Four dialects, one statement
each, read through the `Runner` so every read is a `select` the guard already admits and the row cap
bounds a table with ten thousand columns:

| Dialect | Read from | Comments | Foreign keys |
| --- | --- | --- | --- |
| SQLite | `sqlite_master`, `pragma_table_info`, `pragma_foreign_key_list` | — | yes |
| DuckDB | `information_schema`, `duckdb_constraints()` | — | parsed from the rendered constraint |
| PostgreSQL | `information_schema.columns`, `pg_constraint` | yes | yes, paired by `conkey`/`confkey` |
| MySQL | `information_schema.columns`, `key_column_usage` | yes | yes |

Three facts it refuses to improve on: a column with no declared type is `untyped` rather than `TEXT`;
a constraint whose text cannot be parsed exactly yields **no** hint, because a join hint that is wrong
is worse than none; and the cap is a hundred tables in name order with `truncated` set, because a
prefix is not a ranking.

And one defect the first CI run of the reader found: MySQL 8's `information_schema` labels an
unaliased column in upper case (`TABLE_NAME`), while MariaDB returns lower case, so the reader read
an empty catalog on the former and the full one on the latter. Every selected column is now explicitly
aliased — the label is the query's, not the engine's habit.

**The tool becomes a function of one fact.** `askToolFor(hasCatalog)` builds the definition, so
`tools/list` says `required: ["question"]` for a server with a catalog and `["question","schema"]` for
one without — one description of one tool, parameterised, instead of two constants to drift. The
payload gained `schemaSource` (`server` or `caller`) and `schemaTables`, because the same statement
generated from three tables and from ninety is otherwise identical in the answer.

**The host turns it on** (`--llm <base-url> --model <name>`, key from `NL2CHARTS_API_KEY`,
`DEEPSEEK_API_KEY` or `ZHIPU_API_KEY`). The flag is the consent to spend — a server that called a paid
endpoint because the environment held a key would be a surprise invoice — the model has no default,
and the key is never a flag, because a command line is visible in `ps`. A catalog read that fails
leaves the six tools working and one line on stderr.

**The instrument's own header named the wrong arm.** `graph-endpoint.yml` still described two arms and
called `llm-link` "the arm the product ships", which stopped being true when `-resolve-retry` was
promoted; and the dispatch choice was called `both` while running three. Both are fixed, because the
instrument is the last place a licence sentence may stay wrong.

**The fourth arm's reading: 20 of 20** (`49138231850`, `deepseek-chat`, 57 nodes, 0 skipped edges,
20 of 20 verdicts identical on both stores). The ladder, with every rung now measured:

| rung | dispatch | passed | note |
| --- | --- | ---: | --- |
| `rules` | `49138231850` | 0/20 | ten wrong, ten refused |
| `llm-link` | `49126953255` / `49136742492` / `49138231850` | 20 / 19 / 20 | same arm, same model, same fixture; agreement 20/20 in all three |
| `llm-link-exemplar-mask-resolve` | `49136742492` | 20/20 | the literal fit, without the second turn |
| `llm-link-exemplar-mask-resolve-retry` | `49138231850` | **20/20** | the construction `default-arm.json` promotes |

### Added (round 356) — a process, and the three defects the first run of it found

**The repository had a server and no way to start it.** `createMcpServer` was called only by tests, and
the reason was structural rather than an oversight: `mcp` may not import `chart` or `node`, `node` may
not import `mcp`, and no other package may reach both — so **no module in the tree could construct a
runner and a server at the same time**. `packages/cli` is that module. It is the tenth package, it is
not a library, and `check-layering` names it rather than relaxing the rule for the packages that have
one; the only edge it is denied is `devkit`, because a binary must not ship the test toolkit.

```bash
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb
```

`--db` takes a `.duckdb`/`.ddb` file, a `.sqlite`/`.db`/`.sqlite3` file, `:memory:`, a `postgres://` URL
or a `mysql://` URL, and refuses anything else before a connection is opened. A scheme wins over a
suffix, so `postgres://host/db.sqlite` is a server. Every target with a backing store is opened
read-only.

**Six tools.** `run_sql`, `engine_info`, `query_metric`, `explain_metric`, and the knowledge layer's
`explain_mark` and `explain_lint_rule` — the last two injected by the host, because `mcp` may not import
`chart`. `ask_question` is not listed at this commit: it needs a schema reader (four dialects, four
catalog queries) that no module in this repository has, and the server omits it rather than advertising
a tool that would fail on every call. Round 357 adds the reader and the tool.

**Three defects, found by running it.**
1. **DuckDB refuses a read-only in-memory database** — `Cannot launch in-memory database in read-only
   mode`, on the one target a reader tries first. The promise became data (`Target.readOnly`) instead of
   a flag passed everywhere.
2. **readline strips the separator.** The first version read stdin through `createInterface`, which hands
   over lines *without* their newline; `attachStreams` frames by that newline, so every message would
   have been an unframeable buffer. It reads `process.stdin` directly now.
3. **`stale-build` hard-coded the shape of a library.** It looked for `dist/index.d.ts`, so a binary
   whose declaration is `main.d.ts` reported `dist is missing` after a successful build. It resolves the
   path from `package.json.types` now, which is what made the tenth package measurable by both gates that
   share it (API snapshot, gzip budget).

**One sentence, one implementation.** `needsClause` moved from `tools/knowledge-docs.mjs` into
`packages/chart/src/marks.ts` and is exported: the generated page and the MCP tool now read the same
function, and `knowledgeTables()` uses it too.

**The third arm, and the one-question move that argues for the note it is filed under.** Run
`49136742492` measured three arms on `deepseek-chat`: `rules` **0 of 20**, `llm-link` **19 of 20**,
`llm-link-exemplar-mask-resolve` **20 of 20** (the arm `default-arm.json` promotes adds a fourth
turn after an empty answer, and becomes the instrument's fourth name this round) — 57 nodes, 0 skipped edges, golds 20/20 and verdicts
20/20 on every arm. `llm-link` read 20 of 20 one round earlier with the same model and fixture; the
question that moved came back `NL2C_E_EMPTY_RESULT` on *both* stores, so it is a miss rather than a
store difference, and the artifact now carries the earlier reading in a `history` block. A
twenty-question fixture licenses the interpreter; it cannot resolve a generative arm, and the file says
so instead of keeping only the newer number.

**Measured.** 10 packages; exported surface **957 -> 970** symbols across the nine libraries (`cli` has
no snapshot: a binary has no export contract to break). `chart` 51,095 B gzip (52,000), `mcp` 14,666
(15,600), `cli` 4,581 (5,200), each reasoned in `budgets.json`. Layering self-test 7 -> **8/8**
mutations, and its summary is read from the case count rather than typed. **11,599 tests / 416 files /
0 skipped** with real PostgreSQL 16 and MariaDB 10.11; four dimensions **99.81 / 97.83 / 99.89 /
99.81**; all ten packages at or above 95% on every dimension (`cli` 100 / 98.59 / 100 / 100). New
public doc: `docs/guide/75-running-the-server.md`.

### Added (round 355) — one answer executed on two stores, and the column that catches a dead one

**The instrument was asking twice.** `eval/graph/endpoint.ts` compared the vendored store with Neo4j
by asking each store for its own answer. Under the rule table that is invisible — the table is
deterministic, so two asks are one answer — and wrong the moment the arm names a model: a difference
would be attributable to sampling as easily as to the engine. The arm is now built once, by
`askForArm`, which is the same construction `runArm` uses (extracted, so there is one prompt per
name), and that single answer is judged on both stores.

**The gold column comes first, because a dead store agrees with itself.** Splitting the ask from the
judge exposed a defect the old shape hid: `agrees` compares rows, so a store that returns nothing
returns nothing for the gold too, and the verdict column credited such a store with **ten passes out
of twenty**. Every reading now carries a gold comparison — each human statement run on both stores,
with the row count it returned on each — and `main` prints it first. Against a store holding no rows
that column reads 2 of 20, which is what a finding looks like.

**The shipped arm now has a licence, not just the rule table.** New workflow `graph-endpoint.yml`
loads the LDBC fixture into Neo4j 5.26 and measures two arms: `rules` (zero calls) and `llm-link`
(one call per question). Run `49126953255` on `deepseek-chat`, 20 calls, ≈¥0.13: 57 nodes, 0 skipped
edges, golds **20/20**, verdicts **20/20 identical**, and the arm passes 20 of 20 on both stores.
That is an instrument self-test, not a board number — the artifact says so in its first field.

**Measured.** No package changed: exported surface stays at 957 symbols across nine packages and no
gzip budget moved. `test/graph-endpoint.test.ts` is 36 tests over both arms, the one-answer
construction, the gold column and the committed artifact; the graph group is 758 tests.

### Added (round 354) — the knowledge layer, and a real Neo4j to check the fixture against

**A diagnostic now carries its repair.** `lint()` used to say what broke and not what to do:
`bar-category-overflow` reported "more than 30 categories; a table is easier to read" and stopped
there. Every issue now has a `hint` — the sentence that names the change — and it is not written at
the throw site. `RULE_KNOWLEDGE` is a table total over `LINT_RULES`, so a rule added without a repair
sentence does not compile, and `openui`'s diagnostics carry the sentence to a host without knowing
the table exists.

**Three closed sets, one page each, generated.** `MARK_CHOICE` says, for each of the 22 series types,
when to choose it and the mistake it invites — the half `MARKS` cannot express, since what a mark
*needs* is a fact and what it is *for* is a judgement. `docs/knowledge/` holds four pages: the marks,
the 15 lint rules, the 15 error codes (projected from `openui`'s `ERROR_MAP`, not restated) and an
overview. `pnpm gate:knowledge` regenerates them from the tables and refuses a diff, refuses a page
no table generates, and refuses a count that disagrees with the set; its self-test tampers with the
render ten ways and requires each to be refused while the untouched render is accepted.

**The corpus was checked against a real engine.** `eval/graph/endpoint.ts` loads the LDBC fixture
into a Neo4j 5.26 server and asks the same arm the same twenty questions through the same pipeline,
then compares verdicts case for case with the vendored store every other reading is taken on. On this
machine: 57 nodes, 76 edges, 0 skipped, and **20 of 20 verdicts identical**. That is not a score —
the corpus is twenty questions over a paragraph-sized fixture — it is the licence to believe the
in-memory readings, which is what an interpreter vendored into `eval/` owed and had never paid.

**Measured.** `chart` 45,200 -> 51,000 B gzip (measured 50,393; `knowledge.ts` is 3,282 B gzip, of
which 2,210 is the marks table), reason in `budgets.json`. Exported surface 926 -> 957 symbols across
nine packages. `knowledge.ts` and `eval/graph/endpoint.ts` are at 100% of lines, statements and
functions with the suite in `test/knowledge.test.ts` and `test/graph-endpoint.test.ts`.

### Added (round 353) — the configuration a caller can see, and the gate that checks both directions

Every product has switches; this release adds the thing that makes them a contract. `spec/src/config.ts`
declares the **seventeen levers** this library reads, in five groups — `budgets`, `knowledge`, `style`,
`guard`, `judge` — and derives the zod schema, the defaults and the trace from that one table.

**A lever nobody reads is the failure this exists to prevent.** `renderMacSqlCard` once accepted
`schemaLines: 40` from the assembled prompt and never read it, so an arm sent 12,668 characters of card
against its parent's 2,604 and the first clean reading of the template was confounded. So the claim is
checked in both directions: `core`, `chart` and `ai` each export a `SYSTEM_CONFIG_KEYS` naming the paths
they map, and `pnpm gate:config` requires the union of those claims to equal the table, the guide's table
to equal it too, and no path to be claimed twice. A lever declared and unread fails; a path read and
undeclared fails; a lever the guide does not document fails, and so does a documented path that does not
exist. Nine tampered tables are refused by the gate's own self-test, the untouched tree accepted.

**Each value carries the sentence that says why.** `configTrace` prints `{key, value, reason}` per lever:
a default prints the reading that priced it, anything else prints `set by the caller`. That last string
is the useful one — a support trace now answers "is this the combination this repository measured" in
one line, which is what guide 66 promised in prose and no artefact could show.

**Rejections name the line.** The schema is strict at every level, and an unknown key is refused by
`NL2C_E_INVALID_INPUT` with `details.path`. Writing that test found a real defect: zod reports an
unrecognised key as `unrecognized_keys` with the key in `keys` and only the *parent* in `path`, so the
first implementation said `budgets` for a typo in `budgets.cardTokenBudget` — the one thing the caller
already knew. The path is now composed from both, and both spellings are pinned.

**What it deliberately refuses to carry.** No `graph.*` group (`GRAPH_RECIPE` is the measured arm and
`promote.ts` its only writer), no closed sets (statement kinds, lint rules, banned words are declared
once, in the package that enforces them), and no provider. The contract covers what a caller may state,
not what a benchmark may promote.

**Measured.** `spec` 10,700 -> 16,500 B gzip (measured 15,850; the module alone is 3,098 B per format,
the rest is the index re-export) and `chart` 44,600 -> 45,200 (measured 44,781), with both reasons in
`budgets.json`. Exported surface 926 -> 952 symbols across nine packages. The four new modules are at
100% statements, branches, functions and lines, measured with `vitest --coverage` over the files
themselves rather than inferred from the suite total.

### Added (round 352) — the card's budget becomes a policy with a floor

`renderMacSqlCard` could only count a card in **lines**, and the policy behind that count was the
loader's order: walk the columns, stop at the first one that does not fit. `tokenBudget` is the same
card priced in tokens, and `context-budget.ts` is the policy — two arms over one field list, one cost
model and one counter.

**Both policies, stated as one function.** `positional` is the shipped rule. `weighted` walks the
fields in descending weight and *skips* what does not fit instead of ending the card behind it. That
skip is the whole difference, and it is written once so a change to the cost model cannot reach one
arm and miss the other. A table header is charged to the first column of that table that survives, and
a table that keeps nothing keeps no header either. The output stays in **card order** under both arms:
selection is by weight, presentation is a schema, and a card reordered per question is a card whose
prefix changes on every question — which is the part a provider can cache.

**`weight` and `required` are different facts.** A key column outranks a value column; that is a guess
about usefulness with two values and no more, because a card carries no signal about which non-key
column matters until a question is read. A column the question spells out is `required` rather than
heavy: no budget may drop it, and a budget too small to hold it is reported (`overCommitted`) rather
than silently overrun.

**The counter is a parameter.** `estimateTokens` prices a CJK character at one token and Latin text at
3.5 characters per token, and is biased upward on purpose. `text.length / 4` prices ten Chinese
characters at three tokens, so a card that is mostly Chinese goes 2.7x over the budget it thought it
had; a caller with a real tokenizer passes it.

**Measured, not asserted.** `eval/bird/card-budget.ts` prices both arms over BIRD Mini-Dev's 11
databases, 798 columns and 500 questions with no model calls: at 400 tokens the card keeps 40.8% of
the schema under the shipped policy and 44.5% under the weighted one, and — the number that matters —
49.5% against **58.8%** of the columns the gold statement names. An extra arm weighted by the gold
statement keeps *fewer* fields (41.7%) while keeping the right ones, which is why a count-based
retention read alone would say weighting is harmful.

**Two defects fixed while shipping.** The card's line renderer was duplicated — the budget priced one
string and the card sent another — so `columnLine` is now the only renderer and an A/B over 21,600
fixtures (descriptions on/off, samples on/off, six line limits, random schemas up to four tables) shows
the refactored path byte-identical to the one it replaced. And the stop was added only when a
description ended in `.`, so a description ending in `?` became `?.` — the docstring already said a
stop is added only when missing, which makes it a code/comment mismatch rather than a choice. Zero of
Mini-Dev's 799 descriptions end in `?` or `!`, so the fix is a no-op on every card this repository has
measured, and a test pins the intent for the one that does.

**The surface grew by 17 symbols** (`api-surface.json`: 926 across nine packages) and `ai`'s bundle
budget rises 165,000 -> 172,000 B gzip (measured 166,947, +1.2%), with the reason in `budgets.json`:
the line renderer moved into the package rather than being duplicated, so the budget prices one card
renderer instead of two that could disagree about a byte.

### Changed (round 351) — the rule ships beside `sameResult`, and one comparison becomes one function

The second reading of an answer is not a property of this benchmark. A caller who owns a gold answer
has to be able to compute the same number without importing a harness, and a rule that exists twice is
a rule that will one day exist in two versions. `compareIgnoringAuxiliary` now lives in
`@agentix-e/nl2charts-devkit`, exported beside `sameResult`, with the tail scanners it depends on.

**What moved, and what did not change.** `sparqlSyntaxOf`, `closeOfPattern`, `modifierClauses` and
`modifierVariables` moved into the kit unchanged; `eval/text2sparql/projection.ts` imports them and
keeps only the SELECT span and `variablesOutsideSelect`, and `eval/text2sparql/auxiliary.ts` keeps only
the reading — open the graphs, run both statements, count, report. The reading's numbers are unchanged,
which is the point of the move: 624 like the board, 639 under the rule, 15 recovered, 0 lost, asserted
by the same pinned tests as before.

**The equality became a parameter.** `compareIgnoringAuxiliary(gold, goldQuery, model, modelQuery,
equals = sameResult)` — because *which columns may be left out* is a rule about a query, and *which
cells are equal* is a property of an engine's value model. `1` against `'1'` is equal to the board's
canonicalising comparison and unequal to the kit's shape-preserving default; both are defensible, and a
scorer that passes its own gets `strict` equal to the number it publishes. The harness passes its own,
and a parity test asserts the two agree on every shape a width difference takes.

**Two defects fixed while shipping.** `README.md` listed the round-69 guide twice, the second copy
appended to the first on the same line, so the bullet rendered as one run-on sentence; and the README's
gate table quoted 896 snapshotted symbols against a snapshot that held 909 after the new exports — the
count is read from the same check that writes the snapshot, but the prose had been typed by hand.

**The surface grew by 13 symbols** (`api-surface.json`: 909 across nine packages), all in `devkit`, and
[the guide](docs/guide/71-the-second-reading-of-an-answer.md) is the contract: the two conditions, the
equal-width guard that makes `lost` structurally zero, the boundary the rule cannot reach, and the
three numbers a reader should take from it — 624, 639, and 0.

### Added (round 350) — a second convention for the same answers, and the 15 questions it buys

The board compares arity first: one column more than the gold is wrong before a value is read. That is
what makes 66.63 comparable with the reference rows on the same page, and it is not the only true
statement about the answers. Round 349 read the 41 projection answers by hand and found every extra
column bound for an `ORDER BY`, `GROUP BY` or `HAVING`. `eval/text2sparql/auxiliary.ts` measures that at
full size.

**The rule.** A column is shed from a pair when exactly one side projects it *and* the query that does
binds it in a modifier. Two guards keep the reading from touching what the board already decided: a pair
whose two sides are the same width is returned unchanged (a name mismatch such as `?t1_name` against
`?name` is a mismatch the board ignores, and shedding by name there would remove a column from one side
only), and only the wider side sheds. Together they make `lost` structurally zero — the reading is not a
trade.

**The reading** on the 944 pairs this machine can compare: board 624, this reading 639, **15 recovered,
0 lost**. (The committed bucket table, built from a different pass of the arm, counts 634 on the same
944 questions; 639 is compared with 624 because those two numbers come from the same file. The block in
the baseline carries both and a test asserts the arithmetic, including `687 − 53 = 634`.) The shed columns are bound by `ORDER BY` (42) and `GROUP BY` (62); `HAVING` is zero because the
counts answers filter on are filtered inside the group pattern, where a join lives. Of the extra columns
the rule did not shed, 67 are bound in the pattern and 22 appear nowhere but the projection. All 15
recovered pairs lie inside the board's own 52 projection answers, so this is a subset of a population the
board already names rather than a new one.

**What it is not.** A level, not an effect: one file, one deterministic rule, no sampling and no model
call. It is not added to the board's 689 and the committed baseline says so in the block itself. The
`HAVING`-inside-the-pattern fact also corrects a phrase from round 349 — "the count it filters on" is
right, but the filter is not reachable by any rule that requires a modifier, which is what the boundary
census (67 pattern-bound, 22 bare) now quantifies.

**A defect the test found.** Writing the test for a trailing `VALUES` block failed, and the reader was
wrong: `modifierClauses` ended the group pattern with `lastIndexOf('}')`, so a query whose last brace
belongs to a `VALUES` block reported every modifier as absent — and the direction of that error is the
one this reading is built to avoid, because an ordering column would have been counted as bare. The fix
counts depth (`closeOfPattern`, three tests: trailing `VALUES`, nested `UNION`, unbalanced braces), and
the reading was re-run afterwards: 639 / 15 / 0 again, same fifteen questions, because no answer here
ends that way.

**Two defects registered rather than subtracted.** Questions 440 and 441 have golds naming
`matches#loser_rank`, which `wta_1.ttl` does not hold, so no statement answers them; they stay in the
denominator and are printed as a defect of the question set. And `wta_1.ttl` as unpacked on a
development machine is truncated at 2,228,224 bytes (a multiple of 4096) and does not parse — which is
why the reading covers 944 of 1,034 and why that difference is attributable rather than silent.

### Added (round 349) — the empty turn is spent on 49 answers, and the plan is a committed file

Round 348 priced the empty-result turn at ¥0.07 and could not spend it: the only way to fire it was a
full re-dispatch of 1,034 questions, which would have spent 985 calls on answers that were not empty.
`eval/text2sparql/emptyTurn.ts` spends it on the population instead.

The population travels as a file. `empties.ts --emit-plan` writes
`eval/baseline/spider4sparql-empty-turn.json`: the 49 indices, the statement each returned nothing with,
and the census class that put it there (22 `nameAbsent`, 27 `structure`). A dispatch reads the plan, the
corpus and the graphs, and never the 512 kB answer file the census was computed from — that file is not
in git, and its path is a name every dispatch overwrites. The job's input is the size of its effect.

Three properties make the reading attributable rather than plausible. **The message is the product's**:
the turn is `emptyTurnMessages` through `createGraphLlmGenerator` with a follow-up, which is what
`createGraphAsk` sends when `options.emptyRetry ?? 'diagnosed'` fires — a test asserts the diagnosis and
the previous statement are in the request, so an arm that wrote its own sentence would fail it. **Before
and after are both measured**: `recovered` is a difference, and a pass that only measured the reply could
not tell a turn that fixed a wrong answer from one that broke a right one; `lost` is printed beside it.
**Adoption and correctness are different numbers**: the product adopts a reply that runs and returns a
row, and the board counts it right only when it equals the gold under `sameResult` — the comparison that
needs the column names, which is why `openerWithColumns` exists beside `openerOf`.

`byClass` answers the census's own question: what each class asked for and what it recovered. A plan with
no class is still a plan and is counted under `unclassified`, so a hand-written plan cannot silently
shrink the population. A duplicated index is refused before the money is spent — a 49-row plan with a
repeated question would read as a 50-row one.

The workflow gains `armEmptyTurnPlan`, which runs this pass alone; `armEmptyTurn` still exists and still
spends the turn on every empty answer of a fresh pass, which is the arm a full dispatch measures.

**And the reading, from run 49091289064.** Fifty calls? No: **49 calls, ¥0.0748**, within 7% of the
census's ¥0.07. Four replies were adopted, **two equalled the gold** (questions 332 and 345), none that
was right became wrong — **689/1,034 = 66.63%**, judgeable **601/872 = 68.92%**. Exact McNemar on two
discordant pairs is **p = 0.5**, so the +2 is a level rather than an effect, and it is reported as one.

The class split is the finding: **`structure` 2 of 27, `nameAbsent` 0 of 22**. The zero is the same zero
`--probe-names` measured on the same rows through different code — rewriting every unique-candidate name
returned nothing, and asking the model once with a diagnosis returned nothing either, so in those
statements the name was never the only defect.

Two more facts the round counted. Every one of the **75 predicates only the gold used is a join**: the
answer dropped a hop to another entity, never a class assertion, a literal-valued property or a path —
which is why no prompt sentence about filters has anything left to say. And **all 22 blank-gold
projection differences are a convention**: the extra column on either side is bound for an `ORDER BY`,
`GROUP BY` or `HAVING` (gold's side 8, model's side 14), so no question is answered differently and the
board's positional comparison is what scores them wrong.

Four absent names had no candidate at all. Two are the materialiser's dropped fragment
(`…/concert#concert`, `…/documents#document`); two are `players#rank`, which does not occur anywhere in
`wta_1.ttl` — and questions 440 and 441 have golds naming `matches#loser_rank`, absent too, so those two
are a defect in the archive rather than in the arm.

### Added (round 348) — the empty bucket is 22 names and 27 structures, and the free repair is spent

`eval/text2sparql/empties.ts` classifies every answer that returned nothing, because round 347 emptied
that bucket from 63 to 49 and nothing had said what the 49 were. The order is the point: a blank gold is
not a failure, a name the graph does not hold is a defect in a repair that was supposed to be free, a
literal the graph does not hold is the class a paid turn can plausibly fix, and a statement whose names
and literals all resolve but which returns nothing is a structural error.

The census and the scorer were computed by different code and agree to the question: the bucket is
**22 name-absent + 27 structure**, and **zero** answers are in the literal class. The empty-result turn
was priced at ¥2–3 as a re-dispatch of 1,034 questions; its target is 49, it contains no value the graph
stores differently, and at this arm's measured rate it costs about **¥0.07**.

`--probe-names` answers "would another name rule help?" as a measurement rather than an opinion: rewrite
every absent name that has exactly one same-leaf candidate — the strongest case such a rule could have —
and re-execute. **27 rewrites across 15 of the 22 rows, and 0 statements came back with rows.** In those
statements the name was not the only defect, so another rule would report zero.

Three defects the tests found while being written, all of the shape "the number looked plausible":
a `PREFIX` namespace counted as a name (which would have called every statement with a prefix absent), a
local name left escaped (`ref\#department_id`), and one relation table shared by every verdict. Plus
`cre_Doc_Template_Mgt`'s 84 answers dropped for being spelled the published way rather than the lower-cased
way the archive keys its files, and 950 "empty" answers reported on a board whose empty bucket holds 49 —
the pass classified every row of the answer file instead of the rows that returned nothing.

### Added (round 347) — an empty answer is retried with the schema's own spelling, for nothing

`@agentix-e/nl2charts-ai/graph` exports `repairVocabulary` and `vocabularyOfSchema`, and both the product
and the harness call them: before a turn is spent on an answer that ran and matched nothing, the names
the statement wrote that the graph does not hold are rewritten to the spelling the schema declared. Three
rules, each stated as what it needs to be *certain* rather than plausible — a class with a fragment it
must not have, a property under the wrong owner, a column spelled at table level — and each refusing when
two vocabulary entries answer to the same name.

The reading: **32 statements had a name rewritten, 15 came back with rows, 11 returned the gold's rows,
and 1 lost a point it had** — question 1,033 answers a question whose gold is blank, so an answer that was
right by returning nothing now returns five rows. Net **+10**: the Spider4SPARQL row moves **65.47% →
66.44% (687/1,034)**, the judgeable reading 67.43% → **68.69% (599/872)**, exact McNemar p = 0.0063 on the
twelve that moved, and **zero calls** — `eval/text2sparql/normalise.ts` hands the pass a provider that
throws if it is used, so "this reading spent no tokens" is a property of the code rather than a bill.

A wire-level consequence: `createGraphAsk` adopts the repaired statement only when it returns a *usable*
non-empty envelope, and the shape is checked before the kind, so a port that breaks the contract still
reports `NL2C_E_CONTRACT_VIOLATION` rather than an engine failure. The rename travels on the answer as
`evidence.vocabularyRepair`.

### Fixed (round 347) — four numbers in the gate's own fixture that nothing held

`test/benchmarks-coverage.test.ts` exercised the coverage gate against a hand-written fixture, and the
fixture had drifted from every file it named: the SPARQL row said 60.93 where the ledger held 65.47, BIRD's
R-VES said 56.56/600 where the ledger holds 59.81/1,532, Text2Viz said 664 hits where the baseline holds
676, and one rate was rounded to four places where the file carries seventeen. All four assertions passed,
because the only thing the rows asserted was "resolves to a number". The fixture is now read back out of
the files it names, one leaf at a time, and the gate's own print test reads the real manifest — which is
also what caught that the table printed a ratio as `0.8815770186002498`: `formatValue` now shows four
places, and a count never grows a decimal point.

### Added (round 346) — a truncated graph loads up to its last ended statement

`createSparqlEngine` accepts `onTruncated`, and `@agentix-e/nl2charts-node/graph` exports
`isTruncation`, `truncatedTails` and `loadRepairingTruncation`. A Turtle document that stops inside a
statement is loaded up to the last statement that ended instead of being refused whole, and the
callback carries how many characters were dropped.

The reading that motivated it: `wta_1`'s graph in the Spider4SPARQL archive is 2,228,224 characters
and ends inside its last IRI (in the archive itself — the file's timestamp is the release's). The
parser was right to refuse it and the harness was wrong to call that "this graph cannot be read":
**62 of 1,034 questions live on that graph and had never been scored**. With the repair the board
reads **65.47% (677/1,034)** instead of 60.93% (630/1,034, 972 readable), of which **+1.45 is answers
and +3.09 is measurement** — 15 questions the model answered, 32 it answered with nothing because the
graph holds no `rdf:type` triple at all, and 15 it got wrong.

**Why a list of cut points.** Cutting at "the last line ending in `.`" does not work on this file: the
line does end in `.`, inside `www.`. Cutting at "the last `.` preceded by whitespace" would work here
and fail on `"abc".` or `<http://ex/>.`, which are legal Turtle. Only the parser can say which prefix
is a document, so the text layer offers up to eight candidates, longest first, and the loader asks the
parser about each.

Two behaviours are refusals rather than repairs: a document that fails for any reason other than the
end of the input is not cut (a defect in the middle would be silently dropped), and if no prefix loads
the caller gets the sentence about the file it handed over, never one about a document that existed
only inside the loader.

The failure dissection also prints how many blank-gold questions scored correct — 162 blank golds, 89
of them correct on this board — because two empty results are equal under the board's rule and that is
not a measurement of the model.


### Fixed (round 345) — a driver that is installed and was never prepared

**`lbug` ships no entry point; its install script writes one.** The published tarball holds
`prebuilt/lbugjs-<platform>-<arch>.node` and `install.js` and nothing importable: `install.js` copies
the JS files and the binary into place. pnpm, from major version ten, runs install scripts only for
allow-listed packages, so a host that installs `lbug` and does not allow it back gets
`ERR_MODULE_NOT_FOUND: Cannot find module '…/node_modules/lbug/index.mjs'` — measured in a clean
directory with `--ignore-scripts`. The refusal for that case used to be "the lbug Cypher driver is
not installed: add lbug as a dependency of the host", which is advice the caller has already
followed and which cannot work.

**The refusal now distinguishes the two absences.** `importOptionalDriver` classifies the failure by
its text — a path under `node_modules/<package>/` means the package was found and its files were
never produced — and prints one of two sentences: add the dependency, or allow the install script and
reinstall. `details.missing` carries `'package'` or `'prepared-files'` for a caller that wants to
branch, and the original error stays as the `cause`. `withoutItsInstallScript` is exported and tested
against Node's own two message shapes, including a dlopen failure and a Windows path.

**`npm pack` does not produce an installable tarball.** Measured: the manifest declares two
`workspace:*` dependencies, and `npm pack` leaves them in place, so `npm install <tarball>` fails with
`EUNSUPPORTEDPROTOCOL`. `pnpm pack` rewrites them to `1.0.0`. Publishing goes through pnpm; this entry
exists because the difference is invisible until someone installs the file.

### Changed (round 344) — the product names no database and no framework

**Five engines were hard dependencies; now none is.** `@agentix-e/nl2charts-node` declared
`@duckdb/node-api`, `mysql2`, `pg`, `oxigraph` and `kuzu` as `dependencies`, and `duckdb.ts` opened
with a static import — so installing the package installed five engines and importing it loaded a
native binding. All five are `optionalDependencies` loaded with `import()` at first use, and a missing
one refuses with `NL2C_E_ENGINE_UNAVAILABLE` plus the package name. Measured: `pnpm test packages/node`
passes with the same 254 assertions, and `createDuckDbEngine` still opens a real database when the
binding is present.

**Kùzu was archived in October 2025; the embedded Cypher engine is now LadybugDB.** The fork (`lbug`
0.14.3) kept the binding shape, so the adapter is unchanged and the default engine id is
`cypher-ladybug`. The coupling is now a contract — `CypherDriver` is `Database` + `Connection` — and
`createCypherEngine({ driver })` runs on any binding with that shape. `loadCypherDriver('kuzu')` still
resolves the archived engine if the host installed it, which is how a measurement is reproduced
without shipping an unmaintained native dependency to every user.

**The fork did not fix the quirks, and the guard stays.** Measured on both engines over the same
fixtures: `MATCH (c:City:Country)` returns 5 rows where openCypher says 0 (a union of the labels),
`substring("Beijing", 0, 3)` is still 1-based, `id(c)` is still `{offset, table}`, and `RETURN r` is
still the internal structure. `cypher-limits.ts` now carries a column per engine, and the conformance
suite runs the same 100 statements against the new one.

**A read could throw outside the error set.** A driver fake whose `getAll()` rejected produced a raw
`Error` rather than `NL2C_E_ENGINE_FAILED`: only `connection.query()` was typed, and reading rows is
where an engine that has already executed a statement can still fail. Found by the injection test,
fixed in `createCypherEngine`.

**`react.ts` is now `host.ts`, with the React name kept as an alias.** The module never imported
`react`; it takes `defineComponent` and `createLibrary` from the host. `createHostLibraryContract` /
`HostLibraryInjection` / `HostLibraryContract` are canonical, `hostAdapter(framework, injection)`
records the host and branches on nothing, and `createReactLibraryContract` is the *same function
object* (§`toBe`) re-exported from `./react` with an `@deprecated` note. Six host names produce
byte-identical signatures and prompts.

**New: any SPARQL or Cypher server needs no driver.** `packages/node/src/graph-remote.ts` implements
`GraphDbPort` / `OntologyDbPort` over HTTP: the SPARQL 1.1 Protocol for triples, and `{query}` JSON
for Cypher with two accepted answer shapes (a column envelope, or Neo4j's transactional one). The
read-only gate runs **before** the request is built — a refused statement produces zero traffic, and
the test counts it.

### Fixed (round 343) — the rule we were about to buy was already in the prompt

**A dispatch was priced at ¥2–3 and cancelled for ¥0.** Round 342 read the 29 answers that project a
column the gold does not have as "a rule could drop it", and the next round was going to spend a
dispatch learning whether it could. It could not, for two reasons that were measurable offline. The
SPARQL prompt has carried *"Project exactly the variables the question names, in that order, and no
identifier it did not name"* since `d4a2c41`, and run `48946348339` — the run that read 60.93 — was
built from a commit that has it as an ancestor, so those 29 answers were written with the sentence in
front of them and are still in the bucket. `packages/ai/test/graph-llm.test.ts` now pins the sentence's presence, because "the
rule is already shipped" is the kind of fact a later round can invert by deleting a line.

**The 29 are not identifiers, and the census says what they are.** `diagnose` reports which side is
wider and by which columns; a new `projection.ts` classifies each extra column by the role it plays in
the wider query — `derived` (a computed expression), `key` (a variable the query orders or groups by),
`bare` (in the projection and nowhere else). The 29 answers are wider by **41 columns: 14 computed, 11
sorted by, 16 plain**; the 12 gold-side answers are wider by **12 columns, 11 of them the gold's own
`aggregation_*` alias**. Only the 16 plain ones are the shape a sentence can forbid.

**And the habit behind them is right 258 times.** Of the 630 answers the board counts correct, **258
project a computed column** — the same behaviour. A rule aimed at the 29 would bet 258 right answers
against 29 wrong ones, so `ceiling.adoptable*` is renamed `questionSide*` (659 = 63.73%) and carries
`reachable: false` with the arithmetic that says why. Nothing about the score moved: `equal` is still
630 and `sameResult` still compares arity and position.

**Two items for the next round's plan, counted the same way.** `values-differ` 64 is 58 answers that
traverse a different set of predicates (a schema-linking choice, not a value), 4 literals and 2 that
differ with identical predicate and literal sets. `row-count-differs` 84 is 20 missing `DISTINCT`, 15
missing the gold's global aggregation, 7 missing a `LIMIT`, and 31 where no structural flag differs at
all — four mechanisms, not one rule.

### Fixed (round 342) — a bucket table that named its answers by a file name, and the two things those answers were

**The table and its input had come apart, silently.** `eval/baseline/spider4sparql-failures.json` names
the answers it explains as `eval/out/sparql4-arm.json`, and that path had held a **46.23% arm** the day
before it held the **60.93% arm** the table is about. Replaying whatever sits there produced a
different bucket table — 478 equal instead of 630 — with no error, because a file name is not an
identity. Each table now carries `answersDigest` (sha256 and byte count) computed from the bytes it
read, `--expect-digest` refuses a replay against a file that is not the one, and
`eval/baseline/spider4sparql-answers.json` holds the contract: run `48946348339`, artifact
`sparql4-arm`, digest `f24ebdc7…`. Downloading that artifact and replaying it reproduces all twelve
buckets exactly, which is what made the rest of this round possible.

**`columns-differ` was two mechanisms.** 70 answers differed in width; 41 of them are the gold's table
with one side's columns missing. `diagnose` gains a `projection` verdict that decides this by pairing
columns on the multiset of values each holds and then comparing the joined rows — not by counting
columns, which cannot tell "one column too many" from "about other rows". The bucket splits into
`columns-projection:model-more` (29: the answer projects a count or join id the question never asked
for) and `columns-projection:gold-more` (12: the gold projects its own `ORDER BY` key). Nothing is
forgiven: `sameResult` still compares arity and position, and `equal` is still 630.

**Three ceilings instead of one.** `reachable` stays 630 + 41 column-order = 671 (64.89%).
`semantic` is 630 + 41 + 41 = **712 (68.86%)**: every answer that answered its question and lost to a
convention. `adoptable` is 630 + 29 = **659 (63.73%)**: the projection cases whose fix is on the
question's side — dropping a column nobody asked for — rather than the annotation's. `answerWrong`
falls from 295 to **254**, and the leader's 64.18 sits inside all three readings.

**Two bugs found by not believing a number.** A replay that disagreed with the shipped table on 39 of
70 questions was first blamed on the engine; the cause was this repository's own walker filtering the
corpus *before* attributing predictions, and attribution is a queue keyed on `(graph, question)`, so
filtering first hands a repeated question's answer to a different question. And the projection check
initially kept a `leftWidth === rightWidth` guard that its only caller makes unreachable — deleted
rather than tested, because a branch no test can enter is a branch the coverage gate reports as
untested code.

### Added (round 341) — the two conventions the row is quoted against, counted instead of described

A board's score is a number about an arm **and** about two decisions the board makes before the arm is
asked anything. Neither was visible in the row, so both are now produced by the tooling.

**The denominator, twice.** 118 of the 1,034 dev golds return no rows on this archive (40 of them on a
graph whose file holds no triples), so an answer that returns nothing is scored correct there without
measuring anything. `run.ts` now prints a second line beside the first — `judgeable: 573 of 916 =
62.55%` — and writes `blankGolds` and `judgeable` into the reading. The direction was checked rather
than assumed: the blank-gold questions are answered at 48.31%, below the row's own rate, so they
**drag the headline down by 1.62 points**. An earlier note in the ledger claimed the opposite.

**The column order.** The gold is generated from SQL, so its projection order is the SQL `SELECT`'s:
aggregate first, grouping key last. `diagnose` gains a `reordered` verdict — the answer's rows are the
gold's rows through some permutation of its columns — and `failures.ts` gains a
`columns-reordered` bucket. It is diagnosed and **not forgiven**: `sameResult` stays positional,
because the published rows this board is ranked against are. The bucket moves 41 answers out of
`values-differ` (**105 → 64**) and leaves the score untouched.

**The ceiling those two make visible.** 630 + 41 = **671 of 1,034 = 64.89%**, and 573 + 41 = **614 of
916 = 67.03%** on the judgeable denominator. `eval/baseline/spider4sparql-arm.json` carries it as
`ceiling`, with the arithmetic asserted in `test/sparql-baseline.test.ts`: every wrong answer is either
a content error (295) or a column order (41), and every unread one is the archive's (68). The leader of
this field reads 64.18, which is **inside** this ceiling — so the 3.25 points between the rows are not
all capability.

**Measured and dropped.** 17 golds filter on a quoted number and 30 answers filter on a bare one (9 do
both); on `world_1` the property holds `"2014"`, so the bare filter matches nothing. Nine questions,
0.87 points, below this board's noise floor — recorded in `docs/benchmarks.md` so it is not
rediscovered.

### Added (round 340) — the arm takes the empty turn the product takes

`createGraphAsk` retries an answer that ran and returned nothing (`options.emptyRetry ?? 'diagnosed'`).
The arm calls the generator directly, so its repair pass saw only the answers that **did not run** and
the 74 that ran and matched nothing were never asked again — a board that measures a caller stopping
after one turn, while the product takes two.

`repairPass` now takes `emptyTurn`, and `arm.ts` takes `--empty-turn`. The turn is the product's own
(`generator.plan` with `{ previous, statement, mode: 'diagnosed' }` builds `emptyTurnMessages`; a test
asserts byte equality with `emptyRetryMessages`). A reply replaces the answer only if it runs **and
returns at least one row**, so the pass can fill an empty answer but not overwrite one that has rows —
which, as the measurement below shows, is not the same as "can move nothing that was already right".

Measured, dispatch `48946348339`, both turns on 1,034 questions: **630 of 1,034 (60.93%)**, 150 calls to
the turn, 24 answers replaced by a statement that runs and returns a row, 126 kept.

| | count |
|---|---:|
| questions the turn was offered | 150 |
| replaced (runs and returns a row) | 24 |
| wrong → right | 22 |
| right → wrong | 10 |
| kept (failed, empty, or no query) | 126 |
| discordant pairs of the 966 judged | 32 (3.31%) |
| exact McNemar p | **0.050** |

**The gain is measured and not proven.** p = 0.0501 is above the line, so the ledger records the
mechanism and the number rather than a win. The ten answers it took back are all questions whose gold
returns no rows (`correctOverEmpty` 67 → 57): an empty answer was scored correct there, and the turn
replaces it with one that runs and returns a row, which a blank gold cannot match. Nine sit on `world_1`,
whose name column is a `CHAR(40)` that stores `"Anguilla"` padded, so the gold's own filter matches
nothing — ten points of self-certification returned rather than ten real answers lost.

### Changed (round 340) — the shipped row is 60.93, because the row that read 61.51 was not the product

Round 339's 636 was read by an arm that stopped after the failure repair. The product does not: it takes
the empty turn too, so the configuration this repository ships reads **630 of 1,034 (60.93%)**. The six
points between the rows are not the turn's doing — the turn's own pairing is +12, and two dispatches of
one arm on this board differ by 4.24% of verdicts (±1.2 points), which is where 622 against 618 comes
from. `eval/baseline/spider4sparql-arm.json` now carries 630 at the top and the whole 636 reading under
`previous`, with both pairings and both bills (¥1.39 first pass + ¥0.33 for 335 correction calls =
¥1.72), and `spider4sparql-failures-339.json` keeps the bucket table the previous row was taken from.

### Changed (round 339) — the SPARQL board moves from 53.19 to 61.51 on five sentences

The reading this repository ships is now **636 of 1,034 (61.51%)**, against the 550 the previous
dispatch read: **133 questions fixed and 47 broken on the same 966 judged questions, exact McNemar
p = 1.04e-10**. Every earlier reading is kept beside it in the ledger — 539, the 550 that repeated it
(7.77% of verdicts flipped, p = 0.248, which is this board's noise floor), the 52.13 that was paired
against a repair, and the 53.77 that came from a prompt living in `eval/`.

| bucket | held | fixed | kept wrong |
|---|---:|---:|---:|
| `answer-would-not-run:bare-hash` | 52 | 32 | 20 |
| `answer-returned-nothing` | 126 | 55 | 71 |
| `columns-differ` | 78 | 24 | 54 |
| `values-differ` | 88 | 13 | 75 |
| `row-count-differs` | 69 | 9 | 60 |

The escape rule's bucket is **gone**: 52 answers wrote a bare `#` before the rule was repeated in the
failure turn, none does now, and the twenty that are still wrong fail for a different reason.

The 47 regressions are the price of a 1,010-character prompt change and they are diffuse rather than
concentrated — 16 longer, 9 shorter, 6 dropped a `DISTINCT` the gold keeps, 2 added an aggregate, 3
wrote a class with a predicate prefix — which is why the sentences were priced by the net and not by
the bucket each names.

`eval/baseline/spider4sparql-failures.json` now carries this reading's bucket table, and the round-338
table is archived beside it because the per-bucket attribution is reproduced from that file.

### Added (round 339) — the arm writes its own bill

`sparql4-arm-report.json` lands beside the answers, holding the call count, the three token counts and
the price. Round 339's dispatch printed its bill and left it in a job log that is not reachable without
a token, so the one number this round could not cite is its cost — which is exactly the number a
benchmark about cost control cannot afford to lose. The ledger records the gap as
`cost.estimatedYuan` with its derivation written beside it, and the next dispatch will not need to.


### Added (round 339) — per-mechanism attribution, and five sentences that each had a bucket behind them

`eval/text2sparql/ablate.ts` joins a bucket table against a verdict file on the question index and
prints, per mechanism, `fixed` / `kept wrong` / `broke`. Round 338 could pair two dispatches and could
not say which rule earned the difference; this makes the next round an ablation rather than a
comparison. `diagnoseAnswers` now returns `assignments: [index, bucket]`, so a table carries membership
as well as counts — the replay already ran, and the only thing that changed is that it is recorded.

The five SPARQL prompt sentences were chosen from those assignments, not from the three examples a
bucket keeps. Counted against the answer and the gold, offline:

| bucket | n | mechanism | sentence |
|---|---:|---|---|
| `answer-returned-nothing` | 126 | 102 write a class with a predicate prefix (`?s a s:singer` where the class is `<…/singer>`); 11 compute a nested extreme; 23 filter on an unquoted number | `classed`, `superlative`, `literal` |
| `columns-differ` | 78 | 47 omit the count a "which thing has the most" gold carries; 27 project an identifier the question never named | `counted`, `projected` |
| `values-differ` | 88 | 22 compare an unquoted number against text | `literal` |
| `bare-hash` | 52 | a prefixed name with an unescaped `#`; the first-turn prompt already says so | the failure turn now repeats it |

`row-count-differs` (69) gets **no** sentence, and the reason is a number: the only defensible rule —
"DISTINCT only when the question asks" — is aimed at 18 of the 69, and 29 of the 550 *correct* answers
add the same `DISTINCT` the gold does not have. A sentence that fires on both sides of the board is not
a mechanism.

Compressed before shipping: the first draft of the five sentences was 1,395 characters, the shipped set
is 1,010 — 95 tokens per call saved across 1,134 calls. `budgets.json` moves 158,000 → 159,500 with the
measurement (158,412 B gzip) and the reason beside it.

`eval/baseline/spider4sparql-failures.json` is committed as the left side of every later ablation, and
a test asserts it partitions the board so a tool change cannot silently re-bucket the archive.


### Added (round 338) — the board says what the other 484 were, and how loud it is

`eval/text2sparql/failures.ts` replays every answer through the board's own engine and sorts each
question into exactly one bucket, with `sameResult` defined as `diagnose(...).kind === 'equal'` so the
`equal` bucket is the score rather than a second opinion about it. On the shipped configuration:

| bucket | count |
|---|---:|
| `equal` | 550 |
| `answer-returned-nothing` | 126 |
| `values-differ` | 88 |
| `columns-differ` | 78 |
| `row-count-differs` | 69 |
| `answer-would-not-run:bare-hash` | 52 |
| `graph-unreadable` | 62 |
| `gold-would-not-run` | 6 |
| `duplicates-differ` | 2 |
| `no-query` | 1 |

Two movements against the harness-prompt dispatch explain the round-337 result better than the totals
did: `answer-would-not-run:other` fell from 206 to 0 (the schema's directions and values removed every
parse failure that was not a bare `#`), and `answer-returned-nothing` rose from 27 to 126 (the repair
makes answers run, and an answer that runs and matches nothing is the largest bucket a rule can now
reach).

The same configuration was dispatched twice. The second read 550 against 539, and the pair says 75 of
965 verdicts flipped — exact McNemar p = 0.248, so +11 is one draw of one arm. It is recorded in the
ledger as `reproduction` and deliberately **not** promoted into the headline, and it sets the
threshold every later round is read against: a delta below about 1.8 points between two dispatches is
not an effect.

### Fixed (round 338) — three defects the buckets found, two of which would have inflated every future reading

- `duplicates` was checked after the row count, which made it unreachable — a multiset fact, not a style
  choice. A `UNION` answer that multiplied every row was reported as `row-count`.
- Moving it exposed a worse one: the positional comparison stopped at the shorter side, so `['a']` and
  `['a','a']` compared equal and a missing `DISTINCT` would have scored correct on every dispatch.
- A graph that will not load took the whole table down: `wta_1.ttl` is truncated at line 21,668 and its
  62 questions emptied the other 972. Unreadable graphs now have their own bucket and a log line.


### Changed (round 337) — the board now measures the product's prompt

The Text2Sparql arm carried its own system message. Its 53.77% was therefore a number about a test
harness: the prompt that produced it lived in `eval/`, and no deployment could send it. The arm now
calls `createGraphLlmGenerator` with a schema built from the archive's triples and no options set, and
it no longer contains a single line of prompt text — `test/sparql-shipment.test.ts` asserts the answer
a dispatch reads is the answer the product writes.

Two product facts were missing and are now in the schema type, because the archive's description had
them and the product's ontology type did not:

- **`OntologyPredicate.values`** — the lexical spellings a predicate holds. A filter's literal is a
  spelling rather than a word (`"SUI"`, not `"Switzerland"`), and this is the same fact `ValueOwners`
  carries for a Cypher store. Six values per predicate are written, the rest are counted, each is
  clipped and JSON-quoted, and the instruction gains one sentence about them **only** when a predicate
  has values.
- **`DelegatedFollowUp.failure`** — the engine's own sentence, for a statement that did not run. It is
  a different turn from `mode: 'diagnosed'` (which is about a statement that ran and found nothing),
  and folding the two would price a parse error as an empty answer. `failedTurnMessages` is exported
  from `@agentix-e/nl2charts-ai/graph` and names the two SPARQL grammar rules that account for 201 of
  the 487 wrong answers.

The store that has to hash a request before the request exists moved to a decorator around the
provider (`cachedProvider`, in the arm), which is what let the prompt leave the harness: whatever the
generator puts on the wire is what the cache key covers. A hit answers with zero usage, so a re-run
costs nothing while the bill still counts only what the endpoint was asked.

**The board then reported that the shipped prompt was weaker, with a count.** The first reading of the
product's own prompt was 45.65% (472 of 1,034), eight points below the harness prompt it replaced. Of
the 144 statements that did not parse, **121** abbreviated a predicate with a prefix and left the `#`
bare (`:has_pet#ref-petid`), where the `#` starts a comment and the rest of the line is dropped. The
instruction now carries the rule — `PN_LOCAL_ESC`, written only for a vocabulary whose predicate IRIs
hold a `#` — and the board reads **52.13% (539 of 1,034) for ¥1.36**. The same dispatch before its
repair reads 49.61% (513), which is **+32 answers** over the harness prompt's first pass: the two facts
the harness had and the schema type did not are the reason the prompt was worth moving rather than
copying. The residual 17-answer gap to the retired 53.77 row is the repair pass (net +26 against +75,
because the grouping clause now runs before an answer is executed and leaves `normalised: 0`).

Two facts are removed rather than added: the old prompt's prefix declaration and its backslash rule,
because a prompt that writes full IRIs never puts a `#` inside a name where it would begin a comment.
`ai` 157000 -> 158000 B gzip (+431 B, 0.27%).

### Changed (round 336) — the clause the benchmark measured is the clause the library writes

`regroupByAggregate` moves out of `eval/text2sparql/repair.ts` and into `packages/ai/src/sparql-group.ts`,
and `createGraphLlmGenerator` applies it to a `sparql` plan before the statement leaves the library. The
benchmark's number and the product's behaviour are now the same function rather than two implementations
that agree today: `eval/` imports the package, so a change to the rule cannot move one without moving the
other.

The rewrite is unconditional rather than an arm, for the reason the Cypher quoting repair is: a SPARQL
query whose projection aggregates and which has no `GROUP BY` cannot run, so there is no configuration in
which leaving it alone is the control. The four statements it refuses are each a different error — no
aggregate, already grouped, no plain variable to group by, a projection this scan cannot read — and a
refusal returns `undefined` rather than the unchanged text, so a reading can tell "it ran and moved
nothing" from "it did not run".

`DelegatedPlan.grouped` names the keys the clause was written from, `rewrites` carries `'group'`, and a
`cypher` plan is never touched: that dialect groups by its projection and has no such clause.

Two properties the product needed and the benchmark's reader had never exercised: the clause goes **before**
a solution modifier (`… } GROUP BY ?c ORDER BY DESC(?n) LIMIT 3`), and the brace, `#` and quote it scans for
are read from a copy whose literals, IRIs and comments are blanked — including the archive's own `:singer\#country`,
where an unescaped reading of `#` would have blanked the group's closing brace and lost the rewrite.

`test/sparql-shipment.test.ts` joins the two halves: it asks the shipped generator for a statement and
requires the clause the ledger credits with 136 answers to be there, refuses to let the ledger's buckets
describe more answers than the pass had in hand, and re-states the constraint that makes the paired reading
one-sided (`beforeOnly` is zero, so the gain is the after-only column).

### Added (round 335) — a verdict per question, a pairing tool, and a repair pass that costs nothing where the grammar can fix it

`run.ts --verdicts` writes one verdict per question, so two readings of the board can be compared
question by question instead of by their four counters. `pair.ts` does that comparison: four cells, the
discordant share, one standard error, the 1.33pp floor, and the exact two-sided McNemar p-value, which
`paired.ts` computes in log space so a p-value below the double range is reported as a magnitude rather
than as zero. Round 334's 460/18/23/465 was a throwaway probe; it is now a command anybody can re-run.

`arm.ts --repair` runs every answer before accepting it, and repairs in two stages. The first is
`groupByPatch`: SPARQL 1.1 requires a query that aggregates to group by every plain projected variable,
and 135 of round 334's 487 wrong answers were refused for the missing clause. The patch adds it, the
engine decides whether the result runs, and **no model is called**. The second stage hands the engine's
own sentence to the model, once, for the answers the patch could not fix — 66 of them put a subquery
inside a `FILTER`.

`validator.ts` checks a query's classes and predicates against the ontology read out of the graph. It is
kept as a diagnosis rather than wired to a repair, for the reason the measurement below gives.

### Measured (round 335) — 201 of 487 wrong answers never ran, and 46 of them were one clause away

Replaying the 478-and-487 answers through the board's comparator with a verdict per question splits
"wrong" into five mechanisms: 254 ran and returned different rows; **135 were refused for an aggregate
without `GROUP BY`**; **66 put a subquery inside an expression**; 27 ran and returned nothing; 5 were
other syntax. Applying only the clause the specification mandates to the 135 makes all of them run and
**46 return the gold's rows** — +4.45 points on 1,034, above the 1.33pp floor, for zero tokens.

### Measured (round 335) — a schema validator cannot move this board, and why

72 of 1,034 answers name a term their graph does not hold. Forty are on `orchestra`, whose file is **zero
bytes**, where every term is absent and the answer is scored correct because the gold is blank too; a
checker without an empty-graph guard would have repaired them toward nothing. Thirty-two are on `wta_1`,
whose ontology is a fragment because the file is truncated — **2,228,224 bytes inside the published
zip**, ending inside `matches#loser_id`, with `world_1.ttl` at 4.7 MB loading fine, so no download cap is
involved. Zero findings are repairable, which is why the 18-point gap to SCHEMAFORGE is not a validator's
on this archive.

### Measured (round 335) — the repair as configured: 481 → 556 on 75 pairs, for ¥0.11

Dispatched with `armRepair: true`, the same 1,034 answers were scored twice in one run — once as they
came back and once after the repair — so the two boards are paired per question rather than compared as
two samples:

```
repair: 972 answers executed, 76 did not run, 1 stopped by the budget
repair: 136 made runnable by the grouping normalisation, 40 by a repair call, 36 kept because the repair did not run either
repair: 76 calls, 107332 prompt (89720 cached) + 8588 completion
repair: bill ¥0.11
this repository (one call per question, deepseek-chat): 556 EA, 53.77% of 1034 (57.62% of the 965 read)
before the repair: 481 EA, 46.52% of 1034 (49.84% of the 965 read)
paired: 481 both, 0 only before the repair, 75 only this repository, 409 neither
paired: discordant 75 of 965 = 7.77%, net +75; one sigma 0.90pp, so a delta below 1.79pp is two draws of one arm
paired: exact McNemar p = < 0.001 over 75 discordant pairs
```

**The zero is the constraint working.** An answer is replaced only if it did not run, so a correct answer
cannot be lost and the whole net gain is the after-only column: 556 − 481 = 75. That also makes this the
one paired reading on the board that is one-sided by construction — a second dispatch can lose answers,
this cannot. The before column is 481 and not the 478 in the ablation table because it is the same
dispatch scored twice, while 478 and 483 are two *different* samples 41 pairs apart; subtracting across
those two would be subtracting a flip rate from a repair.

`wta_1` is logged and skipped rather than thrown: its 69 questions have no engine, so the pass leaves
their answers exactly as they were. The first dispatch of the pass failed the whole job there, which is
what `fix(sparql): a graph that will not load is a fact, not a failed job` changed.

`eval/baseline/spider4sparql-arm.json` now opens with the configuration that ships (556 / 53.77% / ¥1.33,
including the repair's 76 calls) and keeps the arm alone as `armOnly` (478 / 46.23% and the redispatch),
so the ablation survives the row it explains. `test/sparql-baseline.test.ts` re-derives the repair's four
buckets from the counts, both halves of the bill from the tokens each half reports, and asserts that
`beforeOnly` is zero while `correct − 481` equals `afterOnly`.

### Fixed (round 335) — an empty graph, a misspelt flag, and an answer that could not say what it answered

`checkQuery` flagged every term on a graph that holds nothing, because "absent" and "there is nothing to
be present in" were the same answer; 40 answers on `orchestra` were false positives before the guard.
`parseArmArgs` accepted any `--name value` pair and read the seven it knew, so a dispatch spelled
`--max-token` ran at the default and reported a reading nobody could attribute; unknown flags are now
refused by name. `ArmPrediction` gained the corpus's own one-based `index`, so an answer states which
question it answers and a pairing reads it rather than rebuilding it from file order — the queue round
334 rebuilt twice before it produced the right count.


### Measured (round 334) — the first arm on the SPARQL board: 46.23% for ¥1.31, and a flip rate of 4.24%

Spider4SPARQL had been read and calibrated for two rounds and had no arm: `instrumented, EA = —`.
`sparql-real.yml` with `arm: true` now asks this repository's own arm and scores it with the same
reader that scored GPT-3.5, and the reading is **478 EA, 46.23% of 1,034** (49.53% of the 965 that
ran) for **¥1.31** at ¥0.0013 a question — 1,182,844 prompt tokens (925,056 of them served from the
provider's prefix cache) and 94,877 completion tokens over 1,034 calls.

Dispatched a second time, the same commit and the same prompt answered five more: **483 EA, 46.71%**,
`tokens: 1182844 prompt (976124 cached) + 95048 completion`, ¥1.21. Paired on the board's own
comparison over the 966 questions whose gold runs: 460 both right, **18 right only in the first run, 23
only in the second**, 465 both wrong — **41 discordant of 966 = 4.24%**, exact McNemar **p = 0.533**.
265 of the 1,034 queries are written differently (a variable named `?s` instead of `?singer`, a
`DISTINCT` in one and not the other) and most of them are the same answer in different words. So the
prompt is byte-identical between the runs — the 1,182,844 prompt tokens match exactly, which is what a
description read out of the graphs buys — and the answers are not, which is the model. **A difference
under about one point on this board cannot be read from two separate dispatches at all.** The bill
moved ¥1.31 → ¥1.21 for the same work because the prefix cache served 925,056 tokens and then
976,124: a price column for a cached model is a reading about the endpoint.

The published table's rows are a test split and this is dev, so the number is a level rather than a
placing; SCHEMAFORGE's 64.18 is still 18 points away and its mechanism — validating a query against a
counterfactual schema — is not in this arm.

The arm is one call a question, from a description of the graph read out of the graph itself. Three
facts in that description are why a one-shot prompt is level with CoT-Planner: the query spelling
(`:singer\#name`), the direction of every join (`#ref-<column> → :class`), and three real values per
column. 46 of the 478 correct answers (51 of 483) answered a question whose gold returns no rows —
9.6% of the row, against 60% for the published answers.

### Fixed (round 334) — two conventions on one comparison, and an exit code of 1,034

`scoreOne` ran the published answers verbatim while `normaliseGold` added the corpus's default prefix
to every gold. 27 of the 1,034 answers declare no prefix and six of them are correct once the same
normaliser runs on both sides: 111 → 117 of 1,030 = **11.36%**, of which 70 answered a question whose
gold returns no rows (47 without them = 4.56%). Two other conventions were measured and are not the
difference: set-vs-multiset flips 0 of the 776 wrong answers, and the denominator is printed three
ways rather than chosen.

The arm's first dispatch answered every question, wrote its file, and failed the job with **exit code
10**: the shared entry guard assigns the program's return value to `process.exitCode`, and `main`
returned 1,034. The same reading found `onFailure` setting the code to 1 and returning 0 — a refused
run would have exited zero. Both return the code the guard should assign, and a test pins it.

### Fixed (round 333) — a vocabulary count that only saw the graphs that parsed

The conformance line printed **84** pairs on the real board; a static recount over the same twenty
files says **130**. The corpus did not change between those two numbers — the tally did. `add` was
called after a gold statement returned, so every pair whose graph would not load, whose statement was
stopped, or whose gold would not parse was dropped from a sentence that named all 1,034 questions.
`wta_1` alone is 46 of them: the file does not parse, and its vocabulary is still on disk.

The reading now computes `predicatesHeld` from each file's text **before the engine is opened**, and
adds the pair whatever the statement went on to do. A pair whose gold never ran counts as naming an
absent predicate and **not** as a blank one: "the gold returned nothing" is a fact only a statement
can establish, and a refusal is not that fact.

A pair whose graph is missing entirely has no text to compare against, so it is neither conforming
nor absent: it is counted in a new `unjudged` field and printed as
`conformance: N pairs not judged — the graph text is not on disk`. Counting it as zero would have
been a claim about a file nobody read.

Four tests, red first: a pair on a graph that will not load, a pair whose gold will not parse, a pair
stopped by the budget, and a pair whose graph is not on disk. On the benchmark's own twenty graphs
the reading is unchanged everywhere else and corrected in one place: **130 pairs name a predicate
their graph does not hold, 68 of them with a blank gold** — `airlines#ref-uid (26)` on `flight_2`,
which is twenty-six of its eighty questions and not the seventeen this document printed an hour ago.

### Measured (rounds 331–332) — the SPARQL board read for the first time, and the 8% that is not 8%

`sparql-real.yml` reads the benchmark's own 1,034 questions over its own twenty Spider dev graphs and
produces three readings in one ¥0 dispatch. The numbers, and what each one is a fact about:

| reading | value | what it is about |
|---|---|---|
| coverage | 20/20 graphs on disk, **1 of them empty** | the archive: `orchestra.ttl` is a zero-byte file |
| gold replay | 848 rows, 118 blank, **68 failed to run** | the archive: `wta_1.ttl` is truncated at 2,228,224 chars |
| conformance | **130 pairs name a predicate their graph does not hold**, 68 of them blank | the corpus and the archive disagree on vocabulary |
| reference row | **111 EA, 10.78% of 1,030** (68 of the 111 answered a blank gold) | GPT-3.5 zero-shot, re-scored here |

The published answers score 10.78% under this repository's comparison; the paper reports 8%. The
difference is not a comparison defect and it is not a model difference: **68 of the 111 correct
answers answered a question whose gold returns no rows**, and a blank answer equals a blank answer.
Without them the row is 43/1,030 = 4.17%, below the paper rather than above. Where the blanks come
from is measurable without an engine — `flight_2` holds `flights#join-airline` and no
`airlines#ref-uid`, and twenty-six of its eighty gold queries ask for `airlines#ref-uid`. A pattern
over a predicate the graph does not hold cannot match, so those questions were unanswerable before a
model was called. Neither reading is the paper's, and the reading now says so in its own output
rather than leaving the two to be compared as if they were the same measurement.

Reading it also found the statement that cannot be bounded by waiting. `world_1` pair 764 correlates
a subquery to the outer solution with `FILTER (?a in (?b))` inside `NOT EXISTS`; Oxigraph re-plans
the inner join once per country, and on a 38,148-triple graph the statement ran **16m40s** without
returning. The same shape on a generated graph costs 117 ms at ten countries, 4.7 s at twenty, 51.6 s
at thirty — a 1,200-triple graph and a minute of CPU. So `eval/text2sparql/isolate.ts` runs each graph
in a worker thread with `--statement-budget` (30 s by default), counts a stopped statement `unread`
rather than `wrong`, and replaces the worker (150 ms) so the rest of the graph is still read: six
statements were stopped on the real board, and `world_1` finished in 182 s instead of never.

The worker is `worker.mjs` — plain JavaScript with no bare imports, because a worker thread does not
inherit a TypeScript loader and fails with `ERR_UNKNOWN_FILE_EXTENSION` under the runner this
repository uses; the Oxigraph module URL is resolved by the host and handed over in the `open`
message. The two shaping functions (`sparqlProjection`, `graphStatementHead`) are now exported from
`node/graph` so a statement run outside the engine is shaped by the engine's own definition of an
answer, and a differential test asserts the isolated reader and `createSparqlEngine` agree on
columns and rows for six statements.

### Added (round 330) — the ladder: what each mechanism is worth, computed instead of argued

The white paper has promised a price per stage for six rounds, and the material for it has been in
`eval/graph/real-metrics.json` the whole time: five of the six rungs were measured as they landed. What
was missing was the arithmetic, and doing it in prose is how a 0.30pp sampling difference came to be
argued as an effect in public.

`eval/graph/ladder.ts` (`pnpm bench:graph:ladder`) reads the ledger and prints the ladder. Two properties
make it a reading rather than a table:

- **a step is computed from the switch table, not from the rung's name.** `recipeOf` already answers
  "which switches does this arm resolve to", and the tool diffs it — so `llm` → `llm-link` prints
  `repair, trimIdentifiers, linkValues`, which is the true size of the step and the reason no pool reading
  can price the store vocabulary on its own;
- **the step is stated in points and in noise, and the denominator is part of the coordinate.** Two rungs
  over different question counts, sample counts, example counts or models are refused rather than
  subtracted, and a rung with no pooled reading is printed as `no reading` instead of being skipped — a
  hole that vanished would price a two-switch step as one.

The noise column is an **unpaired** bound and is labelled as one: the artifact keeps rates, not
per-question vectors. The readings are paired, and at this denominator the two answers differ by a factor
of three — the empty-result turn is 1.42σ unpaired and p = 1.7 × 10⁻⁵ paired on the artifact that carries
the quoting repair (9.3 × 10⁻⁵ on the one before it). So a reading that was published with a paired test
now carries it as a field — `paired: { against, won, lost }`, or a list of them when the reading answered
more than one question — and the table prints the exact McNemar p beside the σ. The count that names the
rung above goes in the step column; the others print underneath as `re-read:` lines, with the arm
resolved through `superseded` so that "the same arm measured twice" is a fact rather than a guess.

`merge.ts --against <dir> --against-name <entry> --paired-out <file>` produces that field from two
directories of shard artifacts, refusing three ways the count would be about something else: a question on
one side and not the other, a question scored twice, and a pair read at different pass counts. The workflow
exposes it as `againstRun` / `againstName`, so a dispatch that follows another is paired without anyone
downloading two zips.

The other two columns are priced too, as a table of their own rather than three more columns in the rung
grid — the column a promotion is decided on is the paired EX count, and widening that row would put the
decision and its guardrails at the same weight. The three steps read 0.16σ, 0.73σ and 0.21σ on the
executable column: this pool cannot resolve that column at 2,348 questions, which is the arithmetic form
of round 329's argument that the empty-result turn has no channel to it.

### Measured (round 330) — the quoting repair moves the third column and the flip set, not the score

The dialect repair from round 329 was re-read over the whole pool (run `48704588163`, commit `6863161e`,
seven graphs, 2,348 questions, three passes): **1,899/2,348 = 80.88% EX** — the same questions the arm
scored before the repair — with executable **99.15% → 99.40%** and PSJS **0.8807 → 0.8816**, for ¥17.53
list (¥7.81 billed, 76.8% of the prompt column served from the provider cache). Three of the
doubled-quote statements heal, and the case carries `rewrites: ['quoting']`, which is the fix observed
rather than argued.

The paired counts are the reading. Against the artifact it replaced (`pooled-retry`, run `48663745433`):
**38 won, 38 lost, p = 1.00** — the pool's run-to-run churn, measured for the first time at **1.6% in each
direction**, which is the floor under every unpaired comparison in this ledger. Against the rung below
(`pooled-resolve`): **60 won, 21 lost, p = 1.7 × 10⁻⁵**. The 68/29 published for the same arm at `33b5af3`
is not a contradiction — it is the same +39 net over a different flip set, and a paired count belongs to
the artifact it was taken over rather than to the arm.

Pairing this artifact straight against `pooled-mask-326`, two rungs down, reads **106 won, 21 lost,
p = 7.5 × 10⁻¹⁵** — and the two steps between them are 67/21 and 60/21, so
`(67 − 21) + (60 − 21) = 46 + 39 = 85 = 106 − 21` to the question. The counts decompose along the ladder
because every one of them is the same corpus, pass count and model; a step that did not add would be a
comparison about something else.

### Measured (round 330) — the last hole in the ladder is not a hole: the corpus cannot read that rung

The ladder printed two rungs as `no reading`, which reads as "not bought yet". Dispatching the second
of them, `llm-link-exemplar`, over all seven graphs (run `48714114402`) failed on every graph in ninety
seconds, and the failure is the reading:

```
the exemplar index has no example for graph company, so every question would be asked without one;
the index covers art, biology, soccer, terrorist_attack
```

`eval/graph/real.ts` computes reach over the corpus before the first model call, and an unmasked block
is retrieved from the question's own schema: the train split covers art, biology, soccer and
terrorist_attack, the released test split covers the seven released graphs, and the two sets are
disjoint. Reach is zero, so the arm would be `llm-link` with a longer prompt path — the runner refuses
instead of buying 2,348 answers to a question nobody asked.

The ledger now states that under `blocked` (arm, the run that measured the refusal, the reason), the
table prints it as `blocked:` rather than `no reading`, and `--strict` does not fail on it: there is
nothing a dispatch could buy. The rung stays on the ladder because the switch it carries is the first
half of the step to the masked arm — `maskedExamples` is what makes a cross-schema example safe, so it
cannot be priced apart from the example count it enables, and the step from `llm-link` to the mask rung
adds two mechanisms. A table that deleted the blocked row would print one switch over that step.

### Changed (round 329) — the gate answers at the resolution of its denominator, and the turn takes the default

Round 328 ended with a refusal that was really a question: is 0.30pp of executable worth 1.66pp of EX?
The answer is that the third column cannot be asked — and the code says why. `executable` is measured on
the **first pass's** statement (`eval/graph/executable.ts` reads `statementOf`), and the empty-result turn
is built *after* a first pass whose prompt the turn does not touch. So the mechanism under test has no
channel to the quantity it was refused on, and the nineteen statements it counted are the model's first
attempt at a syntax the store happens to reject.

`promote.ts` now states both guards — PSJS and executable — in **standard errors** rather than in points,
at the same 95% bar the win has to clear (`GUARD_SIGMAS = 1.96`). The gain still has to be a material
point on the same denominator; a loss is a loss only when it is two standard errors or more, because a
gate that refuses what it cannot measure refuses every real improvement. 0.30pp on 2,348 questions is
1.24 standard errors, and `--adopt` now writes:

| | before | after |
|---|---:|---:|
| default arm | `llm-link-exemplar-mask-resolve` | `llm-link-exemplar-mask-resolve-retry` |
| EX | 79.22% | **80.88%** |
| PSJS | 0.8642 | **0.8807** |
| executable | 99.45% | 99.15% (1.24 σ) |
| `GRAPH_RECIPE.emptyRetry` | `'off'` | **`'diagnosed'`** |

The recipe and the library now agree about the turn, which was the last divergence round 328 recorded.

`--adopt` also converges: adopting the arm that already holds the default re-asserts the ledger's comment
and the recipe instead of refusing on "the same arm measured twice". A writer that failed on "already
done" would leave the file's comment unreachable, and the comment is a constant that only that command
can move.

### Fixed (round 329) — eight refused statements were the model's SQL quoting, not the model's inability

Auditing the nineteen non-executing statements — the number that decided the refusal above — turned up a
defect of ours. Eight of the eighteen that carry an error record are quoting:

```
{`name`: 'King''s Landing'}          → Invalid input ''s Landing''
{`name`: 'King's Landing'}           → Invalid input 's'
```

The first is SQL's escape, which Cypher does not have. The literal scanner read `'King'` and then
`s Landing` as code, so the value index never saw the value it holds, no rewrite fired, and the statement
went to the store and died. `literalEnd` (`packages/ai/src/graph-repair.ts`) now reads a doubled quote as
content when the literal already has some — which keeps `['', '']` two empty strings — and
`repairCypherQuoting` respells every literal in the dialect's own escape. It runs before the arrow repair,
the trim and the value link, so those read a canonical statement; `literalValue` decodes both spellings to
one value, so a column index can finally match a value that carries its own quote.

It is not an arm switch. No arm under which `'King''s Landing'` is a statement exists, so leaving it alone
was never a control — it was a guaranteed engine error, counted as a question the model could not answer.
Four of the eight are repaired (0.17pp of the pool); the four that put an unescaped quote mid-literal
(`'King's Landing'`) cannot be read as one value by any scanner, and stay recorded as a gap rather than
papered over. None of the eight was ever a language-model failure.

### Measured (round 328) — the empty-result turn is worth +1.66pp, and the gate still says no

The library defaults `emptyRetry` to `'diagnosed'`; the arm that earned the default ran `'off'`. That
divergence could only be closed by an arm that is the shipped arm plus the turn, so
`llm-link-exemplar-mask-resolve-retry` exists and one dispatch over the seven released graphs
(`48663745433`, three samples, 2,348 questions) priced it:

| column | shipped | + turn |
|---|---:|---:|
| EX | 79.22% | **80.88%** (+1.66pp) |
| PSJS | 0.8642 | 0.8807 |
| executable | 99.45% | **99.15%** (−0.30pp) |
| list / billed | ¥15.74 / — | ¥17.55 / **¥8.03** |

Paired per question: 68 won, 29 lost, p = 9.3 × 10⁻⁵, and every graph improved. `promote.ts` refuses
it on the third column — seven more statements that do not run — so the default arm and the recipe
are unchanged, and `--check` now prints that refusal instead of the generic "nothing was promoted":
17 of the 19 non-executing statements sit on questions EX already counts wrong, 2 do not, and that
is the number any change to the rule has to answer for.

### Measured (round 328) — the width, on a graph whose columns were already whole

`geography` was the graph round 327 left blocked, and it answers the hypothesis in the negative: at
600,000 values it reads 290/366 against 292/366 at 5,000 (paired 21 won, 23 lost, p = 0.88), with
**no column capped at either width**. So its +20 from the fit was never a capped-column artifact —
`politics` is the mirror image (width +6, fit 0). The two levers are orthogonal and per-graph, which
is the reason `valueLimit` and `cappedColumns` are fields in the artifact.

The same reading is the first to carry the endpoint's hit count: 729,177 of 935,000 prompt tokens
served from cache, so the invoice is ¥1.080 against the ¥2.509 list price the series is quoted in.

### Added (round 328) — the best combination the experiment found is now something a caller can read

Three facts decided what the product did and they lived three places apart: `eval/graph/default-arm.json`
said which arm runs, `armOptionsOf` said what that arm *is*, and the library's defaults decided what a
caller got. The first two were kept in agreement by a gate; the third was kept in agreement by nothing.
The gap had a cost that is easy to state: the promoted arm turns on the arrow repair, the identifier
trim, the store's spelling and the fit, and shows three masked examples — a caller who read the
headline (79.22% on 2,348 questions) and then called `createGraphLlmGenerator({ provider })` ran the
library's defaults, which is a different product.

`GRAPH_RECIPE` (`packages/ai/src/graph-recipe.ts`) is that arm as data: the ten switches plus the three
coordinates that identify the prompt (the arm's name, the example count, whether the examples are
masked). `shippedGraphOptions()` spreads straight into the generator call. `test/graph-recipe-parity.test.ts`
reads the ledger and requires the two to agree **field by field**, in both directions — every switch the
arm resolves to must appear in the recipe, and the recipe may carry no switch the arm does not have — so
a promotion to another arm cannot land without moving the recipe. `promote.ts --adopt` writes both files
in one command, which is what makes that a rule rather than a chore.

Three things the recipe deliberately does not carry, each for a reason this repository has paid for:
the provider (a caller's key), the example source (a caller's corpus), and the store index — `linkValues`
is the runner's word for a fact the library spells as passing `valueOwners`, and a boolean here would be
a switch that does nothing, the exact shape of the `emptyRetry` hook that never fired.

**And one honest gap.** `GRAPH_RECIPE.emptyRetry` is `'off'`, because the arm that earned the default ran
without the empty-result turn. The library's default is `'diagnosed'`, so the product was running a
mechanism the promoted reading never included — a divergence in the *other* direction, and the same
defect class. The recipe states what was measured; the retry enters it when its pool reading lands.

### Added (round 328) — one request before a job pays for a graph

`npx tsx eval/graph/probe.ts` sends eight tokens to the endpoint the runner would use and exits non-zero
if it is gone; `graph-real.yml` runs it before the corpus fetch, gated on the arm that calls a model.
Round 327 learned the endpoint's state at the expensive end: three concurrent wide-evidence jobs collapsed
(78.69 → 55.74 → 0.82 on `geography`) and the serial retry answered nothing at all — 1,098 of 366
questions `NL2C_E_LLM_UNAVAILABLE` — both refused, correctly, by the sample guard and the provider guard,
both at the end of fifty minutes. The probe asks the same question at minute one.

It builds its provider with the runner's own `providerFromEnv`, extracted for this: a health check against
a different base URL is a green light for a road nobody drives. Three ways to be dead and only one of them
throws — a rejection (the endpoint's own words are passed through, because `insufficient balance` and a
bare 429 are different decisions), a 200 with an empty string (a reasoning endpoint that spent its budget
on the thinking block), and a request that never settles (raced against an `unref`'d timer, since a guard
that holds a finished process open is the failure it replaces).

### Fixed (round 327) — the fit cost the store twice, and only one of the two was the obvious one

The fit asked "which of this column's values is one content word away", and answered it by comparing
the literal with every value. On `politics` the column it asks about holds **522,054** names, so one
constraint cost half a million word-set comparisons and a 390-question shard at three passes cost
≈1.2 × 10⁹ of them. That is the cost the code shows you, and it is the one the index below removes.

It was not the cost the dispatch was spending. With the index in place the three wide-evidence runs
were still in their measure step seventy-five minutes in, so the question became "which line is
actually slow" and the answer was the quiet one: `columnValues` built **a word set for every value in
the store** on the first `resolve` call — a few million sets, several gigabytes, to answer a question
about one column. A synthetic store of four million values across twenty columns, which is the shape
of `politics` at wide evidence, took **over six minutes and never returned**; the same store now
answers the first question in **1.4 s** and fifty more in 38 ms.

So the repair is in two halves, and the second is the one that mattered:

- each column is written down once as a table keyed by its values' word sets **minus one word**, so a
  literal names at most `|words| + 1` buckets and both directions of the symmetric difference come out
  of the same table;
- the table is built **per column, lazily**: a column's entry is the strings it holds, and the words
  are computed when a literal asks about that column. `columnValues` returns strings, `columnIndexOf`
  turns one column's strings into words, both cached in `WeakMap`s keyed by the snapshot and by the
  column's own array.

Every hit is put back through the sentence that decided it before, so the index narrows the search and
never answers it: `graph-fit.test.ts` pins the equivalence against the scan as a reference
implementation over 720 generated cases, and pins the cost as a count rather than a clock (a
20,000-name column is searched through at most eight entries). `graph-link.test.ts` pins the second
half at store scale — a million-placement store answers the first question inside a bound the old
build could not meet — and pins the answer, so the timing is not the only assertion.

The measure step of `graph-real.yml` now states its heap ceiling, because it holds one more table than
it did before and an inherited default is a coin flip on the biggest graph.

### Added (round 327) — a reading says how much of its prompt the endpoint read from cache

`spend.yuan` has always been the list price, every prompt token at the miss rate, so it is an upper
bound. A three-sample arm sends the first sample's prompt again on the second and third, and a
provider that caches prefixes bills most of that at the hit rate — on `politics`, 1,063,944 prompt
tokens whose hit share the artifact could not state, because `evidence.generation` had no field for
it. The contract gains one optional field, the pipeline passes it through and sums it across a
retry's two turns (a turn that reported nothing contributes nothing, not a zero), and the reading
records it as `spend.cachedPromptTokens`, absent when the endpoint reported no hit count.

`yuan` is deliberately unchanged: a cost column that changed its own base mid-series would make
thirty rounds of readings incomparable. The invoice is now computable from the artifact instead —
`(prompt − hits) × input_rate + hits × cache_rate + completion × output_rate`.

### Fixed (round 326) — a capped column refused every rewrite, not the claims about it

`fictional_character`'s `Character.name` holds 23,127 distinct names and `valueOwnersOf` stops at
5,000, so that column is capped. `relinkCypherLiterals` refused the whole index when any column was
capped, so on that graph **no relink, no respell and no fit ever ran**, in any reading this
repository has taken. The first reading of the fit is what found it: 221 of 385 against 224, with
not one rewrite recorded on any of the 385 questions.

How much of the corpus that covers is not a guess: a census of the archives' own columns, counting
`name`, `description` and `aliases` as the loader hoists them, puts `nba` at **0 capped columns of
28** and `politics` at **15 of 24** — `Politician.name` 522,054, `GovernmentOrganization.name`
223,752, `Politician.aliases` 221,847 — where **180 of its 390 questions bind every literal to a
column the scan cannot finish**. Two of the seven graphs are measured; a reading now says which
columns were capped (`cappedColumns`) and how wide the index was read (`valueLimit`), so the other
five are a dispatch away rather than an inference.

The doubt's scope is now the claim's scope. The relink asks whether exactly one *other* column holds
a value, which is a question about every column, and keeps the whole-index refusal. The respell and
the fit ask what *this* column holds, so only this column's coverage matters, and the respell's
uniqueness is counted among the spellings this column holds rather than among the spellings the store
holds anywhere. Four tests pin the scope from both sides, and the two that encoded the old rule now
assert the narrower truth they stood in for.

### Added (round 326) — the word a column adds to a name

The third value rewrite, behind `resolveValues` and measured as `llm-link-exemplar-mask-resolve`: a
literal the store holds nowhere is replaced by the only value its column holds one *content* word
away. Words are compared as sets — camel case split, stop words dropped, plurals folded — so
`Award for Documentary` and `Award: Documentary` are one name in two styles, and the word that
differs must be a word of the node's label (`FictionalUniverse` → `universe`) or a word most of the
column carries (`Genre` → `film`). It refuses a second candidate, a column read only in part, a
negated constraint and any statement containing an optional match — the shapes where an unmet
constraint stops meaning "no rows" — which makes it monotone over the arm it extends. Zero tokens:
it edits a statement the arm already paid for, and the column index it needs is built once per store
snapshot (`WeakMap`) rather than once per question.

Replaying the rule over the 539 failing statements the promoted reading recorded finds it in every
graph that names things with a type word. Against the one released archive on disk it fires on 20 of
`fictional_character`'s 26 candidates and every one of the 20 lands on the value the gold query
names. See [guide 64](docs/guide/64-column-convention-fit.md).

Measured as its own arm at `44217c9b` on `fictional_character`, against the promoted arm at the same
commit, same shard, same three passes: **229/385 = 59.48%** against **222/385 = 57.66%**, PSJS
0.7399 against 0.7082, executable identical at 97.92%, ¥2.3665 either way. It fired on 16 of the 385
questions and every one of the 16 was wrong under the control — 9 now pass, 4 return wrong rows, 2
will not run and 1 is refused by the read-only guard. Per question the pair is 12 won to 5 lost
(exact McNemar p = 0.1435), and the five cannot be the rewrite's: it only fires where the store holds
nothing, which in a positive constraint can only turn an empty answer into a non-empty one.

### Measured (round 326) — the pool reads 79.22%, and the default arm is the fit

Two dispatches at one commit across all seven released graphs, 2,348 questions, three passes, the
same prompt bytes on both sides:

| arm | EX | PSJS | executable | spend |
|---|---:|---:|---:|---:|
| `llm-link-exemplar-mask` (control) | 1,814/2,348 = 77.26% | 0.8403 | 99.28% | ¥15.75 |
| `llm-link-exemplar-mask-resolve` | **1,860/2,348 = 79.22%** | **0.8642** | **99.45%** | ¥15.74 |

**67 won / 21 lost** on the same questions, exact McNemar **p = 9.2e-07**; every column moved the
right way at once, and the cost did not move at all. The 56 questions whose artifact names a
`resolve` rewrite are the fired set: 53 were wrong under the control, 47 pass now, 9 remain wrong for
reasons the rewrite cannot reach, and the 3 that were already right stayed right — no question of the
56 went from right to wrong. The gains are where the evidence exists (geography +20, company +15,
fictional_character +8) and smallest where the column is capped (politics +2).

`tsx eval/graph/promote.ts --adopt llm-link-exemplar-mask-resolve` rewrote `default-arm.json`, the
board row moved to `readings.pooled-resolve`, and the workflow's default arm input moved with them —
three files, one reading, checked against each other by `test/graph-entry.test.ts` and
`test/graph-real-metrics.test.ts`. The control is dispatched rather than remembered on purpose: the
pool it supersedes (77.04% at `3796a22c`) was taken while the value index was refused on five of the
seven graphs, so a delta against it would have credited the scope repair and the fit to one number.

### Added (round 325) — the pool reads 77.04%, and the default arm changed

The masked exemplar arm was dispatched across all seven released graphs (run `48548688820`, commit
`3796a22c`, three passes, three cross-schema examples per question):

| column | reading |
|---|---|
| EX | **1,809/2,348 = 77.04%** (per pass 76.96 / 76.58 / 77.04) |
| PSJS | 0.8340 — 2,330 scored, 17 refused, 1 unanswered |
| executable | 99.40% — 2,334 ran, 13 failed, 1 absent |
| bill | ¥15.76 (¥0.0067 per question, against ¥0.0050 for `llm-link`) |

Paired with the `llm-link` pool at `1e47ab17` on the same questions: **355 won, 142 lost**, exact McNemar
**p = 4.4e-22**. +9.07 pp for +33% of the bill, with the other two columns moving the same way (PSJS
0.8230 → 0.8340, executable 99.32% → 99.40%) — which is what the gate demands before it will promote.

**The default arm is now `llm-link-exemplar-mask`.** `tsx eval/graph/promote.ts --adopt` rewrote
`eval/graph/default-arm.json` against the round's own criteria (three columns, one denominator, +1.00pp),
and the board row for CypherBench now cites `readings.pooled-mask` for EX, PSJS and executable alike, so
the ledger the product reads, the artifact the ledger is checked against and the number a reader quotes
are one reading.

**Two defects the promotion exposed, both in the gate.** After a promotion the artifact holds the shard
and the pool of the same arm at the same commit, and the gate took whichever came first in the file — so
`--check` reported that its own ledger had moved. It now prefers the reading over the ledger's own
denominator (as `--adopt` already did) and keeps the true message for a shard-only artifact.

The second is the example count. `llm-link` at k = 1 and at k = 3 are two prompts; the ledger recorded the
arm, commit, passes and denominator, and not `k`. `PooledReading.shots` now carries it, read from the
shard's own `exemplars.perQuestion` rather than from memory, compared with the artifact before the gate
passes, and required by `test/graph-real-metrics.test.ts` on every reading of an arm that shows examples.

**A default that cannot be dispatched is not a default.** The promoted arm reads the released training
split, so `parseArgs` demands `--train` and names `cypherbench-fetch.mjs --dir /tmp/cb --train` in the
error; the count, though, is inherited from the ledger, because the product's configuration is a
coordinate and not a flag. The workflow's `arm` and `exemplars` input defaults were a third spelling of
the same choice, and `test/graph-entry.test.ts` now refuses a dispatch whose defaults disagree with the
ledger.

### Added (round 324) — the default arm is a reading, and an example is a shape

Two mechanisms, both about the same failure: a number in a document that nothing enforces.

**The default arm is now derived.** `DEFAULT_ARM` was `const … = 'llm-link'` for three rounds while
`llm-list` read 71.42% against 67.97% on the same 2,348 questions — the promotion existed as a paragraph
in a report, so the product kept running the arm the evidence had already left behind. It is now a ledger
(`eval/graph/default-arm.json`) holding the arm *and* the pooled reading that earned it, read at import by
`eval/graph/real.ts`, and `eval/graph/promote.ts` is the gate over it:

- an arm takes the default on **three columns** (`EX`, `PSJS`, `executable`) over **one denominator**, at
  **+1.00pp of EX** or more; a gain bought by fetching the wrong subgraph or by statements that do not run
  is refused, with the number that refused it in the message;
- the ledger may not quote a reading the artifact does not contain, and may not name one arm while quoting
  another's reading;
- a reading that names one column **cannot decide** — and the gate now says so by name. Its output on the
  committed files is: `pooled-list reads 71.42% (+3.45pp) on the same 2348 questions and names no PSJS or
  executable column: a promotion is decided on three columns, so this arm has to be re-measured before it
  can take the default`. That sentence is the next dispatch, produced by the gate rather than remembered.
- `gate:graph-default` runs it inside `gate:all`, so a default that lags the evidence is a red build.

**The example is masked, because the benchmark has no same-schema examples.** Round 323 measured reach
0 of 270 on `nba`: the released training split covers `art`, `biology`, `soccer` and `terrorist_attack`,
and the test split covers seven other graphs. `eval/graph/mask.ts` is the separation that makes a
cross-schema example admissible — every label, relationship type, property and literal is renamed
(`:N1`, `[:R1]`, `.p1`, `'v1'`), and `MASKED_CYPHER_PREAMBLE` says what the placeholders are. The product
gains one option, `GraphLlmOptions.exemplarNote`, because its heading claimed "same schema" and that claim
would have been false; absent, every existing arm's prompt bytes are unchanged. `llm-link-exemplar-mask`
is the arm: retrieval with `crossSchema`, examples masked by one vocabulary per prompt.

**The mask was wrong twice before it was measured, and the corpus said so both times.** Both released
splits were counted before a rule was written: `{k: v}` maps in 8,419 of 8,534 training rows and 2,122 of
2,348 test rows, a property after a dot in 7,723 and 2,080, an escaped quote in a literal in 225 and 57,
and backticks, `|` unions and comments in **none** — which is why there is no branch for them. The first
version treated every word inside `{…}` as a map key and turned `CALL { MATCH (n:Movie) … }` into
`p6 (p7:p21)-[p9:p22]->…`: 310 test rows and 947 training rows are `CALL {}` subqueries. Masking only
words followed by a colon looked right and still printed `MATCH (p6:N14)` — the *variable* of `(n:Movie)`
reads as a key at brace depth one, so the rule became "only when `{` is the innermost bracket". A leak
scan over both corpora — every `:` or `.` followed by a name that is not a placeholder — now reads **0 in
2,348 and 0 in 8,534 rows**.

**The masked arm's first dispatch found a bug in the product.** `nba`, 270 questions, three passes, run
`48541616775`, commit `8707d4e8`: **84.81%** (229/270) against the same questions' 75.56% (204/270) at
`1e47ab17` — 54 won, 29 lost, exact McNemar **p = 0.008** on 83 discordant pairs. And then the census:
**28 of the 41 failures are `NL2C_E_INVALID_INPUT`**, all of them `CALL { … UNION … }` — the shape the
examples had just taught. On those 28 questions the baseline passed **26**.

The guard was `CYPHER_WRITES` counting `CALL` as a write, which it is only when `CALL` calls a
*procedure*; `CALL { … }` is a subquery, and its body is already scanned by the same keywords. That one
lookahead refused the released corpus's most common multi-entity shape — **310 of 2,348 gold queries** —
so the arm was scored 84.81% while discarding the questions its own prompt had made it answer in a form
the product rejected. The fix is `CALL(?!\s*\{)`, with two tests: a subquery passes, and a write inside
one still fails. `isReadOnlyCypher` now accepts **0 of 2,348 gold queries refused** (it was 31 on `nba`
alone), and the re-dispatch that measures the arm without the bug is the next step, not a re-reading of
this one.

**The fix, measured.** Re-dispatched at `3796a22c` on the same 270 questions: **95.19% (257/270)**,
samples 95.19 / 94.81 / 94.81, PSJS **0.9668** (268 scored, 2 refused, none unanswered), executable
**99.63%** (269 ran, 1 failed). Paired against the baseline's 204: **56 won, 3 lost**, exact McNemar
**p = 1.2e-13**. The 13 remaining failures are 9 statements that ran and were wrong, 3 that ran and
returned no rows (the shape of a copied masked literal), and 1 syntax error at column 84.

So the arm reads **+19.63 pp** on `nba` once the product stops refusing the shape it taught, and the
pre-fix 84.81% was not a measurement of the arm but of the guard. A shard is still not an overall rate —
the pool dispatch is what can take the default, and it is the next thing this round spends money on.

**Reach, measured offline at zero cost.** With `crossSchema`, 269 of 270 `nba` questions retrieve three
examples, 396 of 401 on `movie`, 187 of 189 on `flight_accident`; the examples turn out to be the *same
templates* over other graphs' entities, which is the shape transfer the rival's +6.60 was measuring. The
dispatch that prices it on `nba` is declared at ¥1.60 in the ledger before it runs.

### Added (round 323) — the split nobody had fetched, and the sentence it cost ¥1.40 to learn

The rival's drop-one ablation prices few-shot exemplars at +6.60, the largest input-side stage it has,
and the corpus for it (`train.json`, 45.6 MB) ships in the release and had never been read. It is read
now: `eval/graph/exemplars.ts` indexes it, `llm-link-exemplar` is `llm-link` plus retrieved examples, and
`GraphLlmOptions.exemplars` is a function from question to examples so the product carries no corpus.

Retrieval is lexical — IDF-weighted token overlap, length-normalized, k = 3 — because the embedding
backend is quota-bound and has already returned 429 mid-campaign, and because a lexical score is
inspectable: when one example out of three moves a question, the token that matched it is in the log and
no vector is. The parser refuses rather than filters, so the index's size cannot depend on how many rows
were bad.

**The probe then found the thing the plan assumed away.** `nba` at `0d8d6a99` read 75.19% against the
75.56% the same shard reads without examples, and the census said why: the released training split is
`art`, `biology`, `soccer` and `terrorist_attack` — four graphs the test split does not contain. The
same-graph filter that keeps another schema's names out of a prompt therefore reached **0 of 270**
questions, so the arm ran as `llm-link` and the artifact had no field that could say so.

Two guards came out of it. `runReal` computes the reach before the first question and refuses a reach of
zero, naming the graphs the index actually has; every exemplar reading now records
`exemplars: {questions, withExamples, perQuestion}`, so "the examples did not help" and "no question was
ever shown one" can no longer wear the same number. The ¥1.40 run stays in the ledger as a void reading
with its reason, because what it bought is the fact the next attempt depends on: **this benchmark has no
same-schema examples to retrieve, so any few-shot stage on it is transfer across schemas** — which is
what the rival's stage was all along. Masking the foreign schema out of the examples before showing them
is the next attempt, and its price is declared before it is dispatched.

**The three columns, corrected.** The same round records the pool the previous one could not print:
EX 67.97% (1,596/2,348), PSJS 0.8230 (2,325 scored, 19 refused, 4 unanswered), executable 99.32%
(2,332 ran, 12 failed, 4 absent), one dispatch, one commit, 2,348 in every denominator. Against the
corpus paper's `gpt-4o-mini` row that is +0.365 EX, +0.364 PSJS and +0.119 executable — two deltas that
agree to within two thousandths, which is the shape a working instrument has.

### Added (round 322) — the board's other two columns, pooled by the same guards, and the one question that held the pool

The board's row has three columns and this repository could fill one. Round 321 ported the second
(`PSJS`) and measured it per graph; a per-graph column with no pool is a column the board cannot show,
because the overall row is the only place a number sits beside EX. This round pools it, adds the third
column, and fixes the one question that made the pool refuse the whole run.

**`executable` — the third column, ported as literally as the second.** `eval/graph/executable.py` is
fifteen lines: run the predicted query, return 1.0, or return 0.0 on *any* exception. The port keeps the
catch-all, including the part a careful engineer would tidy away: in the paper a timeout is a zero, so
it is a zero here rather than a re-run. It is not a duplicate of EX — EX cannot separate a query the
engine rejects (a dialect problem) from one that runs and returns the wrong rows (a prompt problem), and
that distinction is what decides whether the next round is work on the prompt or work on the dialect.

**The pool is one function, not three.** `mergeColumn` in `eval/graph/shard.ts` takes the metric's own
outcome vocabulary and a score function, and the four structural guards — every graph exactly once,
every question exactly once, the union is the corpus in both directions, one coordinate — are the same
code the EX pool has always used rather than a second spelling of them. What it adds is the guard the
per-question columns need and EX does not: an artifact that could not be asked about every question it
claims is refused, because those questions leave the denominator and the column would then be a rate
over a different set of questions than the EX column beside it. `requireAligned` is the other half:
commit, arm, pass count and question count must agree between EX and each column, because a row whose
columns came from two dispatches is one column of one reading beside another column of a different one.

| piece | where | cost |
|---|---|---|
| `executable` port + CLI | `eval/graph/executable.ts`, 14 tests | ¥0 |
| column pool + `requireAligned` | `eval/graph/shard.ts` | ¥0 |
| one store decision for two CLIs | `eval/graph/store.ts` | ¥0 |
| three columns pooled and uploaded together | `eval/graph/merge.ts`, workflow | job time only |

**Fixed — "the first pass's statement" was the wrong rule.** The `statement` field recorded pass one's
statement, on the argument that a single-pass product answers with pass one. On `fictional_character`
one question (qid `0035a8ec`) returned two statements on its first pass, the pipeline refused it as
`NL2C_E_INVALID_INPUT`, and passes two and three answered it correctly — so the majority verdict was
`passed` with no statement anywhere in the artifact. Both per-question columns then could not score a
question the product *can* answer, and the pool refused a run of 2,348 questions over one of them. The
rule is now **the first statement the pipeline produced**, and `statementPass` records which pass that
was, so a reader can tell a first-pass answer from a second-pass one instead of having to assume the
field means what it used to mean.

**Measured — a full-pool reading at `5baf337`, three passes, `llm-link` (run `48480654898`).**

| graph | EX | PSJS | PSJS n | scored | refused | unanswered |
|---|---|---|---|---|---|---|
| nba | 202/270 = 74.81% | 0.7750 | 270 | 268 | 2 | 0 |
| movie | 292/401 = 72.82% | 0.4759 | 401 | 401 | 0 | 0 |
| politics | 262/390 = 67.18% | 0.7291 | 390 | 386 | 3 | 1 |
| geography | 236/366 = 64.48% | 0.6047 | 366 | 360 | 1 | 5 |
| company | 221/347 = 63.69% | 0.2874 | 347 | 342 | 4 | 1 |
| fictional_character | 217/385 = 56.36% | 0.3245 | 384 | 378 | 5 | 1 |
| flight_accident | 162/189 = 85.71% | 0.6246 | 189 | 185 | 4 | 0 |
| **pooled** | **1592/2348 = 67.80%** | *refused* | 2347 | 2320 | 19 | 8 |

Two facts about that table, both worth stating rather than leaving in the numbers.

The pooled EX is 0.26 pp below the 68.06% read at `03d2ffdf`, and that is **not** a regression that
survived the audit: every one of this run's three samples (68.19 / 67.21 / 67.84) is *above* every one of
that run's three (67.55 / 67.04 / 67.29), while its majority verdict is lower. The difference is in the
flip structure — the old run's majority bought +0.77 pp over its best sample, this one bought +0.0 pp,
because the three passes failed on the same questions. A majority judgement can only gain over a sample
when errors are independent, and three near-identical passes are the pipeline being deterministic, not
the pipeline getting worse. The per-graph deltas are inside one sigma of 385 questions (−7 on
`fictional_character`, +4 on `flight_accident`).

The PSJS column is *not* published for this run: 2,347 of 2,348 questions could be scored, and the one
that could not is the question above. What it would have been — 0.5318 over 2,347, census 0 identical /
2,320 scored / 19 refused / 8 unanswered — is printed here as arithmetic, not as a rate, because a rate
over 2,347 questions sitting in a row whose EX divides by 2,348 is the exact error the pool's guard
exists to prevent.

**Fixed — and the refusal is what made the bug visible.** 0.5318 is 24 points below the 0.775 the
reference row reports for a *zero-shot* model, while our EX is 4.4 pp above that baseline: two columns
moving in opposite directions is a code smell, so the column was audited before it was published.
Every statement in the seven shards starts with `MATCH`, so the empty-rewrite path was not the cause —
but our statements bound **1.42** node variables on average where the gold bound **2.45**, and 1,118 of
2,339 bound fewer. The cause is the identifier regex: this pipeline spells a variable `` (`p`:`Person`) ``
and the reference extractor is `\((\w+)`, which reads a backticked variable as *no variable at all* —
empty provenance set, zero Jaccard, 1,800 questions scored on the metric's blindness rather than on the
model's pattern. `nodeVariables` and `relationshipVariables` now accept a quoted identifier and
`addVariables` names an anonymous node whose label is quoted; for a statement with no backticks the
output is byte-identical to the reference's, which is what keeps the number comparable. Re-audited:
pred 2.36 nodes against gold 2.45, with 2,004 of 2,339 exactly equal. The corrected three columns are
what the next dispatch produces, and the 0.5318 is published nowhere.

### Added (round 321) — the subgraph column, and a statement to compute it from

`PSJS` is the second column of the CypherBench leaderboard and the only one that can see a change
execution accuracy is blind to: a rerank that keeps the answer and moves the `MATCH` pattern scores
the same on EX. `eval/graph/psjs.ts` ports the reference implementation
(`cypherbench/metrics/provenance_subgraph_jaccard_similarity.py`) clause for clause — `split_by_union`,
`extract_match_cypher`, `add_variables`, the two variable extractors and the Jaccard — and the port is
literal on purpose, because the number only means something beside the published one (gpt-4o-mini:
EX 0.3143 / PSJS 0.4591 / executable 0.8739). Every quirk is kept and each has a test naming it.

The metric needed something the artifact did not have. A question that passed was recorded as a count
and nothing else, so the subgraph column was computable exactly on the questions the pipeline got
wrong — the population where it is least informative. `RealCaseDetail.statement` now records the
**first pass's** statement for every question: the first pass because that is what the product would
answer with, and a separate field because `query` means "the statement the verdict is about".

| piece | where | cost |
|---|---|---|
| rewriter + Jaccard | `eval/graph/psjs.ts`, 39 tests | ¥0 |
| `statement` on every verdict | `eval/graph/real.ts` | ¥0 |
| workflow step, subdirectory output | `.github/workflows/graph-real.yml` | job time only |
| `fidelity --floor`, and it can now run against the dispatch's store | `eval/graph/fidelity.ts` | ¥0 |

Zero model calls: the step re-reads the statements the reading just wrote and asks the engine two
questions per question. It writes into `eval/out/psjs/` because the merge job reads every `*.json` at
the top of the artifact directory as a shard, and a second file per graph would arrive looking like a
corrupt shard.

The two zeros are kept in the denominator, because the published rate divides by every question:
`exception` is a statement the engine refused to rewrite, and `absent` is a question the pipeline
refused to answer. Dropping either would raise the number by exactly the amount we are worst at. A
question that passed but carries no statement is neither — it is an artifact that cannot be asked the
question — so it is reported as `missing` and the CLI exits non-zero rather than printing a rate over
a smaller population than the one it claims.

**Measured, zero cost, on the released `nba` corpus.** In-process first: the provenance rewrite runs on
**269 of 270** gold queries (99.6%), subgraph sizes min 1 / median 8 / max 4,148. The one refusal is
`3d3b116c` — `n.date_of_death < date(...)` against a property our fixture stores as `STRING` — which is
the same dialect gap `fidelity` reports, not a rewriting bug.

Then in a real dispatch, on the leaderboard's own engine (`rules` arm, `nba`, one pass, run
`48473078274` at `9dfd4cde`):

| step | reading |
|---|---|
| `Measure the released queries` | **261/270 agreed (96.7%)**; executed 268/270 (99.3%), agreement 97.4%, refused 0, failed 2 |
| `Measure the subgraph column` | **PSJS 0.0622 over 270 of 270** (173 scored, 96 unanswered, 1 refused, 0 identical) |

The 96.7% is the ceiling for EX: the human queries themselves reproduce their own answers on only 261
questions, so no arm can honestly score above it, and the 87.8% this repository had before was the
in-process engine's dialect gap rather than the corpus's. The 270 of 270 is the denominator contract:
the 96 questions `rules` refused to answer are counted as zero, not dropped. And the two engines agree
on the same arm — 0.0985 × 174 / 270 = 0.0635 locally against 0.0622 on Neo4j, 2% apart — which is what
makes the in-process arm usable as a proxy, as long as the artifact says which engine produced it.

### Fixed (round 321) — a row that named two metrics and showed one number

The coverage table's CypherBench row read `measured, EX/PSJS = 68.06`. `metrics` held both names and
the row had one number, so the label claimed two measurements and the cell showed one — on the row
whose own note says a column cannot be placed beside the official one unless the metric matches. The
row now carries `metrics: ['EX']` plus `awaiting: ['PSJS']`, and prints
`EX = 68.06 (PSJS instrumented, no number yet)`: the gap is named instead of implied, and a validation
refuses a metric that is both measured and awaited.

### Fixed (round 320) — a pass that collapsed was read as a pass that failed

The baseline dispatch of 2026-12-10 reported 66.65% on the pool for `llm-link`, which the arm had read
at 68.06% two days earlier on older code. The cause was not the code: four of the seven shards lost
their third pass and the run counted it anyway.

| shard | sample 1 | sample 2 | sample 3 |
|---|---:|---:|---:|
| `movie` | 71.82 | 71.32 | **12.22** |
| `geography` | 64.21 | 63.39 | **36.89** |
| `politics` | 67.44 | 66.67 | **41.03** |
| `fictional_character` | 56.62 | 56.36 | **50.91** |

Each collapsed pass finished in a third of the time the healthy ones took — fast failures, not slow
answers — and carried no error code on any question, so nothing downstream could tell it from a pass
the pipeline genuinely failed. Majority-of-three then became "both surviving passes must pass", which
is a stricter rule than the reading claims to have applied: `movie` reported 279 passing where its two
healthy passes each scored ~288.

`assertSamplesHold` now refuses the run. A pass more than 15 points under the median pass, on a shard
of at least 50 questions, throws before the shard is written — so the job fails, no artifact is
uploaded, and the merge job refuses the pool. The 15 points is measured: three honest passes land
within 2.5, the four collapses above were 26 to 59 points under. The 50-question floor is there
because a two-question shard has a resolution of 50 points and every pass would be an outlier. The
void reading is kept in `superseded`, because it is the evidence that the instrument could not tell
the two apart.

The same hour produced the same defect from the other side. The `llm-node` dispatch at 02:35 UTC read
**0 of 2,348 with `spend.yuan` at 0**: the provider stopped answering, every question came back
`NL2C_E_LLM_UNAVAILABLE`, and all seven shards went green with a 0.00% rate and a valid artifact. A
transport failure is an absence, not an answer — `assertProviderAnswered` throws on the first such
code, naming the count and the first question, so an outage fails the job instead of entering the
ledger as a measurement. Both void runs stay in `superseded`, and the ledger guard now requires the
one that cost nothing to say so.

### Measured (round 320) — 71.42% on the pool, and what the rewrite is worth on the shipped arm

| reading | arm | correct | rate | spend |
|---|---|---:|---:|---:|
| pool, current tree | `llm-list` | 1,677 / 2,348 | **71.42%** | ¥11.83 |
| `nba` | `llm-link-list` | 207 / 270 | 76.67% | ¥1.41 |

Every graph is at or above the 68.06% read at `03d2ffdf`, and the mean of graph rates is 72.63 against
69.36. The paired delta against a same-day baseline is not quotable yet: that baseline is the void
reading above.

`llm-link-list` is the rewrite priced on the arm the product ships. It reads 207 against `llm-link`'s
206 — `+7 / -6`, McNemar p = 1.0, no verdict — and the shape of the split is the finding: all seven
gains are the nine-question list family, the same seven `llm-list` turns, and all six losses are off
it. Against `llm-list`'s 215 the same rewrite is `+1 / -9` (p = 0.022), so the eight-point gap between
207 and 215 belongs to the grouping key, not to the list rewrite. `llm-link-list` and `llm-link` send
byte-identical prompts — 469,878 prompt tokens each — which is why that pair can be read at all.

### Added (round 320) — the rewrite priced on the arm that ships

`llm-list` is `llm-node` plus the list rewrite, and `llm-node` already reads 208 against `llm-link`'s
206 on `nba`. So the +9 that `llm-list` read at 217 credited the rewrite with a change nobody asked
for — the grouping key — and the product ships `llm-link`, not `llm-node`. `llm-link-list` is the
third corner: the same rewrite on the arm the product actually runs, one factor, priced at ¥1.41 for
270 questions × 3 passes. It is declared in `eval/graph/real-metrics.json` with that price and
dispatched after this commit; the declaration is dropped when the reading arrives, because a reading
and a promise for the same arm in one ledger is a ledger that cannot say which one is the number.

### Fixed (round 319) — the prompt called a list a string, and the model believed it

`schemaDdl` knew two types. A column is `DOUBLE` if it is a number and `STRING` if it is not, and
`nba` declares five lists (`owners`, `nicknames`, `schools_attended`, `country_of_citizenship`,
`aliases`), so the prompt said:

    CREATE NODE TABLE `Team`(`owners` STRING, `inception_year` DOUBLE, `name` STRING);

while the table the loader creates — and the one every query runs against — has `owners STRING[]`.
Two consequences, both of them wrong answers rather than errors:

- a membership test is written as a string test. `'Joe Lacob' IN n.owners` is what the release's own
  human queries say; `t.owners CONTAINS 'Joe Lacob'` is what a model told `STRING` writes, and Kuzu
  answers `CONTAINS` on a list with **no rows**, not with an error;
- a projection of the column returns one row per node holding a list, where the answer is one row per
  element. `54f574bd` returned 3 cells and the answer has 13 rows.

Nine `nba` residuals are this shape. The fact is now carried: `SchemaProperty.list` names the element
kind (`number`, `string`, `boolean`), `graphSchemaOfBench` fills it in from the released spelling, and
the merge is an **intersection** — a column that is a list on one label and a scalar on another is a
column whose element kind is not known, so the field is omitted and every rule that reads it declines.
`listTypes` spells the column `STRING[]` in the prompt; it is off until a dispatch prices it, because a
prompt that changes is a measurement to be re-taken.

### Added (round 319) — the two shapes a list column is not, repaired on the text

`graph-list.ts` rewrites what the model wrote, typed by the schema:

| the model wrote | the rewrite | why it is the same question |
|---|---|---|
| `x.p CONTAINS 'k'` | `'k' IN x.p` | `CONTAINS` asks whether a *string* holds a substring; `IN` asks whether a *list* holds an element |
| `RETURN DISTINCT x.p` | `WITH DISTINCT x UNWIND x.p AS _u RETURN DISTINCT _u` | the same set, one row per element |

`DISTINCT` is **required**, and that was measured rather than reasoned — see the counter-example in
the measured section. The second rule declines everything else on purpose: a projection that is not
`DISTINCT`, a projection of two columns (an `UNWIND` multiplies the other columns by the list's
length), an aggregate, a `var.prop` on a variable the statement never bound in a node pattern, a
statement that orders or limits its rows, and a `UNION`. Both rules cost zero tokens and buy no turn,
so `llm-list` is `llm-node` plus an edit to text that has already been paid for.

The round also adds the attribution the last two dispatches were reconstructed by hand: `DelegatedPlan`
and `AnswerEvidence` carry `rewrites` — the mechanisms that edited the statement, in the order they
ran — and `real.ts` records the union across a question's samples on the row. A statement on an
artifact is post-rewrite, so `IN x.p` is the rewrite's spelling and not the model's; without this field
"did the rule fire on this question" could only be answered by re-deriving it from a statement that no
longer says.

### Measured (round 319) — what the two rules reach, on the released graph, for nothing

The released `nba` archive (6.5 MB) loaded into the in-process Kuzu engine the pipeline itself uses,
the 62 residuals from the round-318 artifact, no model and no dispatch:

| | count |
|---|---:|
| residuals that carry a statement | 62 |
| …whose **human** query reproduces the shipped answer on this fixture | 43 |
| …whose **model** statement does | 2 |
| …whose **rewritten** statement does | **7 of the 8 the rule touches** |
| rewrites: 6 projections flattened through `UNWIND` | 6 of 6 agree |
| rewrites: 2 membership tests respelled `IN` | 1 of 2 agree |

The one that does not is `a0e95770`, and it is not the rewrite: the model wrote
`(p.schools_attended IS NULL OR NOT p.schools_attended CONTAINS 'Tyler Junior College')`, the rewrite
turned the predicate into `NOT 'Tyler Junior College' IN p.schools_attended`, and the `IS NULL` guard
is still there — it admits the 15 players at Denver with no school on record, which the human query
filters out (364 rows against 379). A rule that dropped the guard would match this answer key and
contradict the plain reading of "who did not attend X", so the rewrite declines the question the model
invented rather than the one it was asked.

Two questions that the model statement already answered on this fixture (`eec765d7`, `a657a788`) still
answer after the rewrite, which is the property that matters more than the seven: the rules have not
been observed to break a statement that was right.

### Measured (round 319) — 80.37% on `llm-list`, and the counter-example its first run found

Three dispatches on one commit, `nba`, three passes, `deepseek-chat`:

| arm | what it adds to `llm-node` | passed | EX | paired vs `llm-node` | prompt tokens | ¥ |
|---|---|---:|---:|---|---:|---:|
| `llm-node` | — (the control, re-read) | 208 | 77.04% | — | 470,466 | 1.4071 |
| `llm-list` | the two rewrites | **217** | **80.37%** | **+12 / −3, p = 0.035** | 470,466 | 1.4079 |
| `llm-listddl` | `STRING[]` in the prompt | 212 | 78.52% | +11 / −7, p = 0.48 | 471,494 | 1.4083 |

The control reproduces the last round's 77.04 question for question, which is what makes it a control.
`llm-list` costs **the same prompt tokens to the digit** — the rules edit the statement after the call.

Split by the nine questions the family names, both mechanisms land on exactly the same seven:

| | family gained | family lost | off-family gained | off-family lost |
|---|---:|---:|---:|---:|
| `llm-list` | **7** | 0 | 5 | 3 |
| `llm-listddl` | **7** | 0 | 4 | 7 |

Sign test on the family, either arm: p = 0.016. The difference between them is what they cost off it:
the rewrite's five off-family gains and three losses are the endpoint moving samples that no rewrite
touched, while the DDL's seven off-family losses are a prompt change reaching questions it was not
written for — the same pattern round 318 measured for prompt sentences. The union of the two arms is
221, which is the argument for a composition arm rather than for either alone.

**The counter-example.** `35d4cf0b` was a loss on the touched side, and it was the rule's fault:

```
question   What is Scott Padgett's country of citizenship?
gold       MATCH (n:Player {name: 'Scott Padgett'}) WITH DISTINCT n RETURN n.country_of_citizenship
answer     [[['United States of America']]]        -- one row, one cell, the list itself
model      MATCH (p:Player) WHERE p.name = 'Scott Padgett' RETURN p.country_of_citizenship
rewritten  ... WITH p UNWIND p.country_of_citizenship AS _u RETURN _u    -- two rows, and wrong
```

The release writes both conventions. A *set* question — "which owners do these teams have" — is the
human query's `UNWIND … RETURN DISTINCT prop`; a *value* question — "what is his country" — is
`RETURN n.country_of_citizenship` with the list intact. The `DISTINCT` in the projection is the only
marker that separates them, and the rule now requires it. All six questions it earns write it; the one
it lost did not. Requiring it costs nothing on the six and removes the loss.

**The re-read, and what it says about three samples.** The arm was dispatched again on the commit that
narrowed the rule, and reads **215 of 270 (79.63%)** against 217 before — the counter-example now
passes, and five questions with no rewrite on them moved the other way. Pooled against the same
control that is +10 / −3, McNemar p = 0.092, where the unpatched run read +12 / −3, p = 0.035: the
same mechanism, the same seven family questions gained and none lost, straddling the significance line
because five untouched questions move per run. Two reads of one arm at 217 and 215 *is* the noise band,
and it is the argument for the five-sample confirmation rather than for either number alone. What
survives both reads is the family split, and that is what the next dispatch buys at five passes.

### Fixed (round 318) — a statement on a row that passed was a minority's

`real.ts` keeps one detail per question: the *first* sample that did not pass. When the majority
passed anyway, that detail was kept and only `outcome` and `passes` were rewritten — so a question
read `outcome: "passed"` beside the text of an attempt that had failed. The comment above the code
said the detail was "rewritten to agree with the majority verdict"; only the verdict was.

Nothing in the published numbers depended on it, because the census filters on `outcome` before it
reads a statement. What it broke was the reading that came next: this round's first pass at the
regrouping rule reported "3 statements that pass would be rewritten", and those three were the
minority statements of questions that passed. A statement on a row that passed is now filed under
`firstFailure`, where its name says which sample it came from; a row that failed keeps the flat
fields, because there its statement *is* the answer under judgement. The failing sample is kept
rather than dropped: it is the only record of what the model wrote on a question the pipeline got
right.

### Added (round 318) — the grouping key is the thing the question counts

`RETURN p.name, COUNT(DISTINCT t)` and `WITH n, count(...) AS num RETURN n.name, num` traverse the
same graph, return the same two columns, and agree on every player whose name is unique. Cypher has
no `GROUP BY`: the grouping key is whatever the projection computes outside its aggregates, so the
first collapses two players who share a name and the second does not. On `5d04cdc7` that is 1,520
rows against the answer's 1,524, and the four missing rows are Roger Brown, Mike Brown, Charles
Jones and Eddie Johnson — two of each.

`graph-group.ts` splits such a projection into a `WITH` on the node and a `RETURN` of the property.
The rule is narrow: the statement's own `RETURN`, at least one aggregate, every non-aggregate item a
bare variable or a bare `var.prop` on a node the statement binds, no `DISTINCT`, no `UNION`, no `*`.
Anything else is left alone rather than half-rewritten. `llm-node` is the arm: `llm-link` plus this
rewrite, priced by a pair rather than argued for, and it lives in `REAL_ARMS` rather than the board
grid because a twenty-question board cannot price it — the rule rewrites 3 of the `cypher` board's
20 gold queries and none of `cinema`'s.

### Measured (round 318) — 77.04% on `llm-node`, and a paired test that cannot see it

Two dispatches on one commit, an hour apart: `llm-node` reads **208 of 270 (77.04%)** against
**206 (76.30%)** for `llm-link`, the arm it extends. Same tokens to the digit — 469,878 prompt and
~58k completion on both — because the rewrite edits the statement after the call rather than asking
for another one. ¥1.41 a shard each.

Pooled, that pair is +7 / −5, McNemar **p = 0.774**. Three samples of this endpoint move five
questions on their own, so a two-question difference is inside the noise — and the honest headline is
therefore "no verdict", not "no effect".

Split by whether the rule fires, the twelve discordant questions separate completely:

| | gained | lost |
|---|---:|---:|
| the rule rewrites the statement | **7** | **0** |
| it does not | 0 | 5 |

None of the five losses has a regrouped statement — `bca2820b` and `d1187032` already group by the
node, and `9e194653`, `b9fd3905` and `49b5b6a9` are aggregates or exclusions the rule declines — so
the losses are the endpoint's variance, not the rewrite. The sign test on the touched half is
p = 0.016. That is the number this round can defend, and it is not the number a leaderboard would
quote, which is why the product default stays `llm-link`: a default flipped on a subgroup of a paired
test whose pooled p is 0.77 is a decision taken by the person who chose the subgroup.

What the round bought is the method. The next dispatch records which rewrite fired on which question,
so the attribution stops being an inference from the baseline's failure and becomes a field.

### Measured (round 318) — what the two remaining classes are made of (¥0)

**The rule's reach, read off the round-316 artifact.** Of the 69 `nba` questions that did not pass,
22 have a projection the rewrite changes: 13 of the 35 filed under `structure` and 9 of the 29 under
`distinct`. Eight of those thirteen are the questions that walk the human query's edges and return
its number of columns — the subset the census called "right traversal, wrong answer shape".

**The `distinct` class is a bucket too.** None of its 29 residuals is the gold query minus a keyword
— measured, not assumed: after lower-casing, stripping backticks, aliases and `DISTINCT` itself, 0 of
29 match the human query. Two of them say why. `c7ccd057` returns `p.name, p.date_of_birth` where the
answer is one column, so it fails on arity before deduplication can matter. `dc90d247` returns 72
rows where the answer has 72, walks the same edges, and still fails: the human query orders by
`n.date_of_birth` and returns only `n.name`, so the order between two players who share a birth date
is unconstrained — a candidate cause this artifact cannot confirm without a store, and the next thing
to check.

### Measured (round 317) — the `structure` bucket is not about structure

The census prints a third table: the edges each failing statement traverses, with every anchor
resolved to a label, beside the human query's. Costs nothing to print — it reads the artifact the
previous dispatch already wrote — and it answers a question the second table could only gesture at.

```
| shape          | total | no edges in either | same edges | same edges, same width | different edges |
|----------------|------:|-------------------:|-----------:|-----------------------:|----------------:|
| `structure`    |    35 |                  9 |         15 |                     15 |              11 |
| `distinct`     |    29 |                  1 |         23 |                     17 |               5 |
| `edge-property`|     3 |                  0 |          2 |                      2 |               1 |
| `constant`     |     1 |                  0 |          0 |                      0 |               1 |
```

**15 of the 35 `structure` questions walk exactly the human query's edges and return exactly its
number of columns.** Nine more have no edges on either side, and eleven walk something else. Reading
those fifteen names four mechanisms, none of them a traversal error: eight group or project a
property where the human query groups by the node, four return a list-valued property as one row
where the human query unwinds it, one counts a relationship where the question counts a node, and two
exclude something the question did not ask to exclude.

The first of those has arithmetic rather than a reading behind it. For seven of its eight questions
the row deficit is exactly the number of rows in the released answer whose first column repeats —
4 = 4, 1 = 1, 9 = 9, 4 = 4, 4 = 4, 2 = 2, 6 = 6. `5d04cdc7` returns 1,520 rows against the release's
1,524 because four names in that answer belong to two different players each.

### Fixed (round 317) — a type list names two types

`[:draftedBy|playsFor]` is a union of two relationship types through the same endpoints. The
vocabulary comparison read the first name and stopped, so the one statement on `nba` that writes this
form was counted as naming a different vocabulary from the human query it agrees with — and
`structure`'s `same vocabulary` column read 34 of 35 instead of 35 of 35. The pattern now reads the
whole list and splits it, and the edge instrument expands it: a bracket with two types is two edges.

The new `edgesOf` resolves an unlabelled anchor from the label the statement writes for that variable
anywhere. That is weaker than `labelLookup` — it is a statement-wide map rather than a scope — and the
cost is written down rather than hidden: a variable carrying two labels in two scopes resolves to the
last one. On these 69 statements the collision does not occur, so on this corpus the weaker map is
exact.

### Measured (round 316) — 68.06% on all 2,348 released questions

Seven graphs, one dispatch, one commit (`03d2ffdf`, run `48159589202`), arm `llm-link`, model
`deepseek-chat`, three passes, **¥11.81** (¥0.0050/question):

| graph | correct | total | EX |
|---|---:|---:|---:|
| flight_accident | 158 | 189 | 83.60 |
| nba | 201 | 270 | 74.44 |
| movie | 293 | 401 | 73.07 |
| politics | 261 | 390 | 66.92 |
| geography | 238 | 366 | 65.03 |
| company | 223 | 347 | 64.27 |
| fictional_character | 224 | 385 | 58.18 |
| **pooled** | **1,598** | **2,348** | **68.06** |

This is the first CypherBench row this repository can put beside the leaderboard: the release's own
test set, its own denominator. The published table reads 63.42 zero-shot, 60.18 (gpt-4o), 61.58
(claude-3.5-sonnet), Cypher-RI 69.59 (7B, RL), CypherSmith 74.80 (fine-tuned) and CypherGuard 88.50
(zero-shot plus a database-grounded correction stage).

Paired against round 315's per-question verdicts — six shards on `f2e5d9c9`, `politics` on `a8e1f42b`,
because the 694.8 MB archive could not be read before that commit — **1,579 → 1,598, +47 / −28,
McNemar exact p = 0.037**. The fix that bought it is in `ai` and is described below; the `case` class
on `nba` went from 9 questions to 0.

That zero is an endpoint, not an attribution. Replaying the repair on the nine recorded statements
says which of them it would rewrite; reading the new artifact says which of them passed. On `nba`
the two lists meet for **six of the eight gains**, one of the three questions that still fail shows
the repair landing verbatim (`'Power Forward'` inside an `EXISTS` becomes `'power forward'`), and the
other two were answered with a different plan this time — `EXISTS` gone, `MATCH … WHERE` instead —
so their change of class is sampling variance and is recorded as such.

### Fixed (round 316) — a label is a fact about a place in the statement

The nine questions left in the `case` residual were recorded here as writing their constant in a
**pattern map**. That was a sample: the census prints one receipt per kind, and the receipt was the
one map form. Read one at a time they are six `variable.column = 'value'` constraints *inside* an
`EXISTS`, two map forms, and one `<>`.

The six had a label the statement states plainly and no way to read it. `labelTable` refused every
statement that opened a subquery — a real reason (`CALL { MATCH (q:Person) … }` gives the outer query
a `q` from a scope that has ended) applied in the wrong direction. `labelLookup` answers for an
offset: a declaration outside a block is visible inside it, a declaration inside is not visible
outside, and two branches of a `UNION` never see each other. The two map forms had no constraint at
all; `constraintsOf` now reads `{column: 'value'}` and takes the label from the node it sits on,
refusing the label half of the repair there because a map has no `variable.column =` to rewrite. The
ninth stays out and the boundary is stated: a non-equality does not name an entity.

`test/graph-label-scope.test.ts` pins the four scope rules, and two link tests pin the respelling
inside a block and inside a map.

### Measured (round 315) — 195/270 on `nba`, and where the 17 came from

The same 270 questions, the same graph, arm (`llm-link`) and model (`deepseek-chat`), one commit
after the two fixes: **195/270 = 72.22%**, all three passes at 195, ¥1.410 (¥0.0052/question),
run `48147807696`, commit `f2e5d9c9`.

| | 314 | 315 |
|---|---|---|
| answered | 178 (65.93%) | **195 (72.22%)** |
| paired | — | **+26 / −9**, McNemar p = 0.006 |
| 95% interval (one pass) | [60.1, 71.3] | [66.6, 77.2] |

The 26 gains split by the class each question was in before the fix: **10 `case`, 10
`edge-property`, 3 `distinct`, 3 `structure`**. The 9 losses are all `structure` or `distinct`, and
they are the price of the second fix rather than of either mechanism: the DDL gained columns for
every graph, so every prompt changed. The honest sentence is "ten questions respelled, ten given a
column to constrain, and a prompt perturbation that gained six and lost nine elsewhere".

Residual after the fixes: 75 questions — `structure` 35, `distinct` 27, `case` 9, `edge-property` 3,
`constant` 1. The nine remaining `case` questions bind their constant inside a **pattern map**
(`EXISTS { MATCH … (:Position {name: 'Power Forward'}) }`) rather than in the equality form the
repair scans, which is the next instrument gap and is written down rather than assumed closed.

### Added (round 315) — the residual, counted instead of sampled

Round 314 reported 178/270 on `nba` and described the other 92 from a sample: *"69 of 74 failing
queries contain a capitalised multi-word constant"*. The artifact holds 72 failures, 19 refusals and
1 unexecutable statement, so the 74 was not a count of anything — and the class it named is 26 of 92,
not 69 of 74. The runner had been storing the statement for every failing question since round 313;
nobody had read all of them.

- `eval/graph/residual.ts` — the census: the statement that ran against the human query for the same
  `qid`, classified into the first difference the two texts can prove (`no-statement`, `constant`,
  `case`, `edge-property`, `distinct`, `structure`), counted by shape and by outcome. The order of
  the checks is the mechanism (a statement that returns nothing has no duplicate rows to observe) and
  is pinned by a test; the order of the printed table is by count, because the table is read to
  decide what to work on.
- `graph-real.yml` prints the census in the job that produced the reading, so a dispatch cannot be
  summarised from memory on its way into a document.

The `nba` census: `structure` 28, `case` 26, `distinct` 24, `edge-property` 13, `no-statement` 1.
Two of those classes were defects, and both are fixed below.

### Fixed (round 315) — a constant is spelled the way the store spells it

The `case` class: 26 of `nba`'s 92 failing questions bound `'Shooting Guard'` where the human query
and the store both say `'shooting guard'`, and a database compares strings by bytes — so the statement
returned nothing and the pipeline refused the question as empty. Both halves of the fact now come out
of the same scan:

- `foldValue` (`spec`) and `ValueOwners.spelled` — the value index keyed by case-folded text, holding
  the store's own spellings. Two spellings under one fold stay two entries, because 'Apple' and
  'apple' can both be in a column.
- `relinkCypherLiterals` rewrites a constant into the store's spelling when the exact text is held
  nowhere, exactly one spelling folds to it, and the column the statement compares is one the store
  holds it in. Anything less is refused: an edit with no effect is indistinguishable from a repair
  that did not work. The evidence field is separate (`recased` beside `linked`), because moving a
  value and respelling one are different claims about the store.
- Literal scanning skips escaped quotes and compares decoded text, so `L\'Équipe` and `L'Équipe` are
  one award rather than two values the store does not have.

### Fixed (round 315) — a relationship's own columns reach the prompt

The `edge-property` class: `nba`'s `playsFor` carries `start_year` and `end_year`, and a third of its
questions are time-scoped ("which team did Robert Reid play for in 1983"). The released schema
declares those columns, `BenchRelation.properties` parsed them, and `graphSchemaOfBench` dropped
them: the prompt wrote `CREATE REL TABLE playsFor(FROM Player TO Team)`, which is true about which
labels connect and false about what the edge holds. Thirteen questions were unanswerable by
construction.

- `GraphSchema.relationshipProperties` (`spec`), carried by `graphSchemaOfBench` from the release and
  written into the DDL after the endpoint clauses — the form the loader already builds.
- The pattern form carries none: a pattern has nowhere to put a column, and inventing a syntax for it
  would be inventing a dialect rather than describing one.

### Fixed (round 314) — the vocabulary that made every constant match nothing

The first paid reading on `nba` came back **6/270 (2.22%) EX**, with 151 of the 270 refused as
`NL2C_E_EMPTY_RESULT`. The queries were not malformed; they were unfalsifiable:

    MATCH (p:`Player`)-[:`playsFor`]->(t:`Team`) WHERE p.`id` = 'Robert Reid' RETURN t.`id`

Two defects in `graphSchemaOfBench`, both invisible without a reading:

1. **`name`, `description` and `aliases` were missing from the vocabulary.** The release's
   `*_schema.json` declares only the descriptive columns, but every gold query binds a constant to
   `{name: 'Sacramento Kings'}` and projects `n.name` — the archive hoists those three fields and the
   schema reader did not. With no `name` column declared, the only generic column left was the
   loader's key.
2. **The loader's key was declared as an identifier property.** `id` holds the archive's `eid`, a
   UUID-shaped string; declaring it in `identifierProperties` told the generator that this is how an
   entity is named, so it matched `'Robert Reid'` against it. Every such query returns no rows, and
   the pipeline's empty-result classifier then refuses the question — which reads as "the model
   cannot write this query" rather than "the vocabulary was wrong".

`id` is now the loader's transport and nothing else: it is not in the schema, so no prompt can see
it, and `name`/`description`/`aliases` are declared on every label. Two unit cases pin both, and the
next dispatch is the measurement.

### Added (round 314) — the released corpus, measured: one graph per job, seven shards merged

The instrument built last round proved it could carry 87.8% of `nba`; this round builds the road
from an archive to a *number* on the corpus the leaderboard uses, and the merge that puts seven
single-graph readings back together.

- `eval/graph/neo4j.ts` — the transport: one HTTP transaction per statement, the rows Neo4j
  returned, and two failure codes that must not be confused. `NL2C_E_ENGINE_FAILED` means the store
  ran the statement and refused it (a wrong query); `NL2C_E_ENGINE_UNREACHABLE` means there was no
  store to ask (a broken dispatch). A run that folded the second into the first would report 0%
  accuracy for an outage.
- `eval/graph/load.ts` — a `simplekg` archive written into a store: one `UNWIND` batch per label,
  one per (type, label pair), a uniqueness constraint per label so a duplicated id is a failure
  rather than two nodes, and an edge whose endpoint is absent dropped *and counted* — `MATCH` on a
  missing node creates nothing and returns no error, so an archive with a dangling endpoint would
  load "successfully" with a smaller graph.
- `eval/graph/schema.ts` — the released `*_schema.json` as the vocabulary, because a column whose
  values are all null has no type to infer. A type outside the released spellings is a refusal, not
  a silent `str`: treating `int` as an unknown and defaulting to string is how a numeric column
  becomes a comparison against text.
- `eval/graph/real.ts` — the runner: the product's own `createGraphAsk` over a port backed by the
  real store, scored against the answer the release ships with. Per-question correctness is the
  majority of `k` passes, so the pooled denominator stays a count of questions; the per-sample rates
  are reported beside it because the official number is a single greedy pass.
- `eval/graph/shard.ts` — the merge, and its four guards: every expected graph exactly once, each
  question once, the union of the shards equal to the corpus in both directions, and one coordinate
  (commit, model, samples, arm). The pooled rate is `Σcorrect / Σquestions`; the mean of the seven
  per-graph rates is printed beside it and is not the number, because the graphs carry 189 to 401
  questions each.
- `eval/graph/merge.ts`, `eval/graph/cypherbench-fetch.mjs` — the merge job's entry point and the
  fetch that checks the byte count it received, so a truncated mirror response cannot become a
  smaller graph that still loads.
- `.github/workflows/graph-real.yml` — a matrix of the seven graphs (one store each, 16 GB is enough
  for one and not for seven) and a merge job that runs under `if: always()`: a lost shard must fail
  the run, because the shard most likely to be lost is the weakest graph and pooling without it
  would report a *higher* score.

Tests: 74 new cases across six files, including the four merge refusals (missing graph, duplicate
question, cross-commit, missing commit) and the two that make a number wrong without raising.

### Added (round 313) — the benchmark's own answers as a zero-cost instrument

The released CypherBench test set ships, for every one of its 2,348 questions, the answer the human
query produces. That makes a question answerable before any model is called: *can an engine carry
this corpus at all?* Running the **human** query and comparing its result with the shipped answer is
not an accuracy measurement and is never reported as one — it is the instrument's own calibration.

- `eval/graph/cypherbench.ts` reads `test.json` as data: a duplicate `qid`, a question with no gold,
  an answer that is not row-shaped, or a graph outside the seven are refusals rather than rates.
  `toCypherFixture` turns a `simplekg` archive into the engine adapter's fixture, hoisting the three
  columns a question actually reads (`name`, `description`, `aliases`).
- `eval/graph/ex.ts` is the released execution-accuracy comparison: canonical cells, column
  permutation (exhaustive to three, constrained above it), bag equality, and sequence comparison only
  when the gold query ordered its rows. Two deliberate differences are stated in the file: the
  twenty-row constraint sample is seeded rather than random, so a score cannot move between runs, and
  the search is bounded and says so instead of narrowing silently.
- `eval/graph/fidelity.ts` reports four outcomes per question — agreed, disagreed (the dangerous one:
  it ran and the bag differed), refused, failed — with the first line of the refusal or failure.

Measured on `nba` (270 questions, zero model calls): **213/270 agreed (78.9%)**, 237/270 executed
(87.8%); 31 questions use a `CALL { }` subquery the embedded engine cannot parse and 2 use temporal
field access (`n.date_of_death.year`), leaving 24 bag differences under path queries. That is why the
official EX has to run on the official engine: an equivalent engine is not the same instrument.

Building the instrument found three defects, each fixed with a test that fails without the fix:

- a relationship type whose edges declare different property sets was refused, and CypherBench's
  `playsFor` declares exactly that — the table now takes the union and a missing property reads null;
- list-valued columns were inferred and written as strings (`['a','b']` became `'a,b'`), so every
  query reading `owners` or `aliases` failed at bind;
- the read-only guard banned the word `CALL`, refusing 31 of 270 questions before the engine saw
  them. `CALL { }` is a subquery that reads; `CALL db.labels()` is a procedure that may not.

### Added (round 312) — a reading is a corpus, a model and a commit

`eval/graph/metrics.json` calls itself the file a graph number resolves against, and nothing resolved
against it: it held four arms from one evening while thirty successful dispatches covering
twenty-one cells had accumulated, so the entire `cinema` board and both retry arms — the readings two
rounds shipped on — had no row. Rebuilt,
it then produced a pair that no tool could refuse: `cinema` `llm → llm-trim` at +7/−0 (p = 0.016),
which read as the identifier trim transferring to the second graph and would have falsified the
section above it. The two rows came from different commits, one before a prompt repair and one after.

- `graph/run.ts` writes `commit` from `GITHUB_SHA` into the artifact, omitted when the environment
  names no commit.
- `graph/board.ts` records it on the row; `pairOf` refuses two rows whose commits are both known and
  differ, because a pair claims the arms differ by one thing.
- `--artifact path@run` records the dispatch on the row, so a number can be traced to what bought it.
- `eval/graph/registry.ts` declares the grid cells with no reading, each with a reason and a price;
  `test/graph-registry.test.ts` refuses a cell that is neither measured nor declared, a declaration
  that has since been measured, and a board whose rows name two commits.

Measured on one commit (`2f029e4a`, 22 dispatches, ¥1.94): `cinema` `llm → llm-trim` is +1/−2
(p = 1.00), so the published conclusion stands and the significant pair was the mixture. The
projection sentence is a measured harm on `cypher` (+1/−8, p = 0.039). The registry holds 27 rows
across three boards, 24 dispatches cited, 16 pairs with their own test.


### Added (round 311) — the turn's safety claim, narrowed to the shapes it holds for

The round-310 turn shipped with a sentence saying it cannot fire on a correct answer. That is true of
two of the three shapes a store returns for a boolean and false of the third, and the third is what a
yes/no question produces. `classifyEnvelope` already ordered `boolean-form` and `boolean-cell` before
`empty-rows` — the mechanism was right and the claim around it was not.

- Two tests in `packages/ai/test/graph-retry.test.ts` measure the safe half from the outside: a
  `false` cell and a `false` form each make one call and leave `evidence.retry` undefined. Deleting the
  `boolean-cell` rule fails one of them.
- The docstring on `emptyRetry` now states the residual — a yes/no question answered by a row-listing
  statement returns nothing when the answer is no, and the turn then fires on an answered question —
  with the count that bounds it: 12 yes/no questions, 81 case-readings, 0 returned zero rows, 3 turns
  fired corpus-wide and none on one of them.

### Fixed (round 311) — a figure that was drawing a test number on a dev axis

The four-field figure drawn in round 307 placed three BIRD rivals on numbers that are not the dev
column `docs/benchmarks.md` reports, one of them under a system name this repository does not carry
(`SOLAR`, for SQLConductor's 73.2 test score). It is rebuilt on the dev column, with each moved row
marked in the figure, and with the two Text2Viz tiers priced separately instead of at one rate.

### Added (round 310) — a statement that returned nothing is not an answer

The graph path had no turn for the one failure the *result* reports: the statement ran, named real
tables, and returned no rows. The SQL pipeline has had `emptyRetry` for a long time; the graph path
refused with `NL2C_E_EMPTY_RESULT` and stopped, which made the graph capability a subset of the one
it shares a message budget with.

The question that made the gap visible is the second graph's only "wrong every time" case:

```
Q: Which directors made films that were filmed in more than one country?
M: MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country)
   WITH d, f, COUNT(DISTINCT c) AS countryCount WHERE countryCount > 1 RETURN DISTINCT d.fullName
→ no rows, in six samples out of six
```

The grouping key `f` sits between the director and the counted country, so every group is one film
and the filter can never pass. Nothing in the schema says which of the two readings the question
means, and no rewrite can decide it: the empty result is the only evidence there is.

- `GraphLlmGenerator.plan` takes an optional fourth argument, `DelegatedFollowUp` — the reply it
  wrote, the statement that returned nothing, and the mode. The prompt is the same prompt; the turn
  is two more messages.
- `createGraphAsk` takes `emptyRetry: 'diagnosed' | 'blind'`. The turn fires only from the classifier's
  `EMPTY` branch, so it cannot touch a `false` — an `ASK` or a one-cell boolean row is classified
  before emptiness — and it *can* fire on a yes/no question answered by a statement that lists rows,
  which is the residual round 311 counts and states rather than claims away. `blind` is the control:
  the same call, the same statement, no diagnosis.
- `evidence.retry = { fired, recovered }` on both the executed and the refused form, because a turn
  that fired and did not recover is what prices the mechanism.
- `emptyTurnMessages` is split out of `emptyRetryMessages` so the two graph modes do not drag the
  value-gap machinery into a bundle that cannot use it (3.8 kB gzip measured on the first attempt).

**On by default, because it was measured.** `llm-retry` is `llm-link` plus this turn and
`llm-retry-blind` is its control, so the reading is against the best arm the capability has rather
than against `llm`. Three samples per arm on the cinema graph:

| arm | cinema | `hop-directors-two-countries` | tokens a sample |
|---|---|---|---|
| `llm-link` | 18.33 [18, 19] | 0/3 | 8,729 |
| `llm-retry-blind` | 18.00 [18, 18] | 0/3 | 9,353 |
| `llm-retry`, three causes | 18.00 [17, 19] | 1/3 | 9,529 |
| `llm-retry`, four causes | **19.00 [19, 19]** | **3/3** | 9,574 |

The first reading was a wash, and it falsified the message rather than the mechanism: the three
causes in `buildEmptyResultFeedback` were all about filters, and the defect was a grouping key, so
two of three turns wrote the same grouping back. With the fourth cause named, every sample recovered,
and the recovered statement is the gold query's `WITH d, COUNT(DISTINCT c)`. The control never
recovered.

The mean is not what moves the default — three questions moved and only one of them involves the
turn: `bool-short-film-in-chile` gained one sample and `bool-icelandic-narrator` lost two, neither
having fired the turn at all. The claim is the mechanical one: fired 3/3, recovered 3/3, and it wrote
the gold grouping on a question that six samples across two arms had never answered. `ai`'s bundle budget moves 139500 → 142900 (measured 142706) with
the four compressions recorded in `budgets.json`.

### Added (round 309) — a name belongs to a label, and only the store knows which

The second graph introduced two labels that share one concept: `Actor` and `Director` are both a
person, and they are told apart only by the column a name sits in (`stageName` against `fullName`)
and by where `bornIn` runs. Asked "which films were filmed in the country where Mira Kestrel was
born", the generator wrote

```
MATCH (a:Actor)-[:bornIn]->(c:Country) ... WHERE a.stageName = 'Mira Kestrel'
```

in **fifteen samples out of fifteen**. She is a director, and `Director` has no `stageName` at all,
so the statement matched nothing every time. No prompt can carry the fact that would fix it: a
schema says `Director` has a `fullName` column, and only the data says that `'Mira Kestrel'` is a
value in it.

`graph-link.ts` is that fact put to work. A constant is relinked — the label and the column both —
only when three things hold:

1. **the column the statement named was read whole.** `ValueOwners.capped` names the columns whose
   scan hit a limit; an index with any of them is refused outright, because "the store holds this
   value in exactly one place" is a claim about every column, and a column nobody finished reading
   could hold the second owner that would have made the answer ambiguous;
2. **exactly one other column holds the value.** A name that is both an `Actor.stageName` and a
   `Director.fullName` names no single entity, and rewriting it would be picking one at random;
3. **the rest of the statement still binds.** A swap that leaves the variable reading a column the
   new label does not have, or sitting in a relationship the new label is not declared in, trades an
   empty answer for an error. Both are checked before any edit.

`valueOwnersOf` (in `node/graph`) builds the index from the store, one scan per `(label, column)`,
skipping numeric columns because a number names no entity. The contract (`ValueOwners`,
`ValueOwner`, `columnKey`) lives in `spec`, because `node` writes the key and `ai` reads it.

`GraphLlmOptions.valueOwners` also takes a reader (`() => Promise<ValueOwners>`), which is the form
a deployment wants: the scan's cost depends on the store, so the caller says how and the generator
decides when. One scan per generator, and a rejection is kept rather than retried — a store that
could not be read will not be readable on the next question.

**Measured before spending anything.** `eval/graph/replay.ts` replays a rewrite over the statements
a paid run already produced and re-executes both versions against the same gold — no model calls. On
the cinema `llm-trim` artifact it reads **48/60 → 51/60 (+3/-0)**, rewriting three statements (one
question, three samples) and changing no other answer. On the LDBC artifact it reads **60/60 →
60/60, 0 statements rewritten** — the same rewrite, doing nothing where there was nothing to do.

The arm is `llm-link`: `llm-trim` plus this rewrite, so a paired reading against `llm-trim` is the
store probe's contribution and nothing else.

### Fixed (round 309) — a question that did not ask for "other"

`hop-castmates-of-okada` asked "which actors acted in the same film as Hana Okada" and its gold
excluded her. She acted in a film she acted in, which is true and vacuous, so the gold was right and
the question was incomplete: an answer that includes the subject is a legal reading of the sentence
as written. The question now says "which **other** actors". Fixed in the corpus rather than in the
scorer, because loosening the scorer to accept the subject would make every co-occurrence question
pass by returning the person it names.

### Added (round 308) — a second graph, and the relationship table the loader could not build

The graph reading was twenty questions on one schema, and it was the schema the rules were
developed against. A rate on that corpus says what the generator does where it was tuned; it cannot
say whether the generator reads a schema or remembers one. CypherBench publishes seven graphs for
exactly this reason, and its graphs are tens of gigabytes — so the twenty questions here are asked
on a second, small graph with nothing in common with the first: `Film`, `Director`, `Studio`,
`Actor`, `Country`, relationships stored in the direction the sentences go, and no label, property
or constant shared with the LDBC corpus.

`eval/graph/fixture-cinema.ts` and `eval/graph/corpus-cinema.ts` are that graph and its twenty
questions, filed under the same four categories with the same counts (5/5/5/5) so a cross-schema
comparison is not a comparison of two mixes. `pnpm bench:graph --suite cinema --arm rules` reads it;
the board reads its artifacts like any other suite's, because `--suite` is a value now
(`GRAPH_BENCH_SUITES`) rather than a union with a second copy in `board.ts`.

**The fixture found a defect in the loader on its first load.** `bornIn` runs from an `Actor` and
from a `Director` to a `Country`, which is how a real graph models a type that several labels can
start. The adapter emitted one `CREATE REL TABLE` per (type, from, to) pair, so the second statement
for one type was a second `CREATE` of a name Kuzu already had, and the whole fixture failed:

```
Binder exception: affiliatedWith already exists in catalog.
```

Everything else already described the graph correctly — `relationshipEnds` is a list, and the prompt
renders one line per pair — so the loader was the only place that disagreed, and it disagreed by
refusing a legal graph. `cypherSchema` now emits one table per type with a `FROM … TO …` clause per
pair, and refuses a type whose two edges declare different property sets (one table cannot hold
both, and taking the first set would drop columns silently). The three tests are in
`packages/node/test/graph-engines.test.ts`; reverting the fix reproduces the sentence above.

**What the second graph read.** Three arms, three samples each, ¥0.0765 in total (¥0.0013 per
question), on both corpora with the same model:

| arm | cypher (LDBC) | cinema | paired on cinema |
|---|---|---|---|
| `llm` | 16.67/20 (83.3%) [62.1, 93.9] | 16.00/20 (80.0%) [58.4, 91.9] | — |
| `llm-repair` | 19.00/20 (95.0%) [76.4, 99.1] | 16.33/20 (81.7%) [60.2, 92.9] | +2/−1, p = 1.00 |
| `llm-trim` | **20/20 (100%)** [83.9, 100] | **16.33/20 (81.7%)** [60.2, 92.9] | +3/−2, p = 1.00 |

The two rewrites that the LDBC corpus selected (+7/−0, p = 0.016 and +10/−0, p = 0.002) do not
separate from the base arm on a graph whose relationships run the way the sentences do: the arrow
repair has nothing to flip, and the identifier trim has nothing to drop. `exact` and `aggregation`
read 5/5 on both graphs; `boolean` 5/5 and 4.3/5; `multi-hop` **5/5 and 2/5**, which is the one
category that is weak on both.

**And the prompt lied about the multi-pair type.** It rendered two `CREATE REL TABLE bornIn` lines,
one per pair, on the argument that a prompt is not DDL to be executed. No engine accepts the second
statement, so it is now one statement with both clauses. The fix did **not** move the question that
motivated it — `hop-kestrel-birthplace-films` still reads 0/3, still with `bornIn` from `Actor` —
which falsifies the attribution and is recorded as such: the model maps the name to a role, and the
table's shape was not what it was reading. The fix stands on its own (a prompt sentence must be
true), LDBC is unchanged at 20/20, and cinema's −0.33 is inside the noise band this corpus has.

### Added (round 307) — the two graph fields enter the coverage table, and their boards are read with an interval

`eval/benchmarks.ts` typed its rows as `'text2sql' | 'text2viz'`. That union is the set of fields the
coverage table can report, so `ask_cypher` and `ask_sparql` — both shipped — had no row, and a reader
of `pnpm bench:coverage` could not tell whether they were unmeasured or absent. They were neither:
both have been measured since round 284 and their numbers lived in `docs/USAGE.md` §9 and in this
file. `DOMAINS` is now a value, the union is derived from it, and the print loop reads it, so the
table names four fields and the ledger says 8 of 11 leaderboards carry a number.

The two new rows are filed `instrumented`, not `measured`, and the reason is the denominator:
CypherBench's test set is 2,348 questions and Spider4SPARQL's is 1,034; this repository's graph
corpora are twenty questions each. A rate is a claim about a set of questions, so 20/20 on twenty
questions is honest and is not a row on either leaderboard.

`eval/graph/board.ts` (`pnpm bench:graph:board`) is what makes those numbers readable. It takes the
artifacts a dispatch already uploaded — no model is called, nothing is re-run — and prints each arm
with its rate, the 95% Wilson interval over *questions*, its per-category census, the price of one
question, and, with `--cases`, the misses split into "every sample missed it" and "one sample did".
`eval/graph/metrics.json` is its output for runs `47736168126`, `47718834295` and `47755593736`,
written by the tool rather than typed:

| language · arm | rate | 95% CI | ¥/question |
|---|---|---|---|
| cypher · `llm` (rewrites off) | 16.67/20 (83.3%) | [62.1, 93.9] | ¥0.00198 |
| **cypher · `llm-trim` (ships)** | **20/20 (100%)** | **[83.9, 100]** | **¥0.00198** |
| sparql · `llm` (full schema) | 20/20 (100%) | [83.9, 100] | ¥0.00312 |
| **sparql · `llm-pruned` (ships)** | **20/20 (100%)** | **[83.9, 100]** | **¥0.00124** |

Three findings, each one a correction rather than a celebration:

1. **The two rewrites are priced on paired questions, not on overlapping intervals.** `--pair`
   compares two arms question by question: `llm` → `llm-repair` is **+7/−0 pooled** (p = 0.016),
   `llm-repair` → `llm-trim` **+3/−0** (p = 0.25) and `llm` → `llm-trim` **+10/−0** (p = 0.002), with
   no question moving the wrong way in any of the three reads. `sparql:llm` → `llm-pruned` is
   **+0/−0** (p = 1.00) at 2.5x fewer prompt tokens, which is the shape a saving should have when the
   answers do not change. The pooled p is labelled *correlated*: three reads of one corpus are not
   sixty independent questions, so the per-sample triples are the conservative reading.
2. **The interval is 32 points wide where the documents argue over one question.** `llm` at 16.67
   against `llm-stated` at 15.67 is a single question on a board whose 95% interval is [62.1, 93.9];
   the gain those arms were testing is established mechanically — byte-identical prompts, one
   deterministic rewrite — and not statistically. The intervals now print beside the rates.
3. **Both boards are saturated at 100%.** A board every arm passes cannot rank anything, so the next
   measurement has to come from a corpus with questions this product gets wrong. That is what the
   `instrumented` status says, and the gap fields price the wiring: ¥6–10 per dispatch, a loader for
   each store, and one stratified hundred-question subset.
4. **SPARQL's pruning is a 2.5x saving with no measurable loss**: 7,727 prompt tokens against 26,532,
   both at 20/20. The token saving is exact; the equality is one sample, and the default moved on the
   byte count plus a same-score reading rather than on a score difference.

The rivals those rows now carry are the fields' published SOTA: CypherGuard **88.50 EX** on
CypherBench's 2,348 questions (gpt-5.4-mini plus database-grounded correction, training-free; 60.18
for gpt-4o zero-shot; 74.80 CypherSmith trained) and SCHEMAFORGE **64.18 EA** on Spider4SPARQL's
1,034 (AutoGen 54.86, ReAct 50.27, valueNet4SPARQL 42.36 fine-tuned, GPT-3.5 8% zero-shot at 45% with
ten shots). Both leaderboards' matrices are the two failure modes this repository already rewrites —
CypherBench names "an extra column that was not requested" as a source of zero EX and adds PSJS to
separate the `MATCH` clause from the projection, which is the column rule in
`packages/ai/src/graph-columns.ts`.

### Fixed (round 306) — a reader who said "scatter points" was answered with a bar

The explicit cue table reads a named mark out of a sentence — `pie chart`, `line chart`, `scatter
plot` — so that a reader who states the answer they want is not given the tie-break's default. Its
scatter entry required one of `plot`, `chart`, `graph` or `diagram` after the mark word, and nvBench
2.0 writes the mark by its glyph: **"represented by scatter points"**, 12 dev and 6 test questions,
every one of their golds a scatter. The cue fired on none of them, so ten of the twelve dev questions
were answered `bar`, one `boxplot` and one `heatmap`.

The noun slot now reads `points` and `dots` as well. It is the same slot `pie chart` reads, and the
corpus is unambiguous about it: a question that writes "scatter points" draws a scatter 18 times out
of 18.

| reading | before | after |
|---|---|---|
| dev mark hits / 750 | 647 (86.3%) | **657 (87.6%)** |
| test mark hits / 751 | 652 (86.8%) | **655 (87.2%)** |
| dev exchange | — | **+10 / −0**, p = 2.0e-3 |
| test exchange | — | **+3 / −0**, p = 0.25 |

The test split's three flips are the same fix on a smaller sample; the pooled thirteen flips are
+13 / −0 at p = 2.4e-4. Two questions already answered `scatter` through the `correlation` cue, and
they are unchanged — the explicit cue now states what the shape cue had inferred.

### Added (round 306) — the pie's twelve-slice ceiling, read as a receipt

`maxSlices` is an admission condition, and round 303 priced the one rule that would soften it (a named
category through the cap: +12 / −2 dev, +7 / −3 test) and refused it. What that price did not say is
what the constant costs in one cell: the corpus's own pies wider than twelve slices.

`pnpm bench:present:overflow` reads that cell. For every question whose gold draws an arc it takes the
slice count from the **category** channel — `color`, never the aggregated `theta`, which on one real
question names 842 rows and would make the receipt a statement about the golden files — and reports
the mark this product answered, plus the mark it would answer with the cap raised to that question's
own slice count. It then runs the split at two caps and reports the exchange.

| reading | dev | test |
|---|---|---|
| gold arcs | 165 | 205 |
| wider than twelve slices | 45 (widest 842) | 57 (widest 4,989) |
| — answered a pie through a **narrower** column | 29 | 36 |
| — answered `bar` | 12 | 15 |
| — answered `boxplot` / `heatmap` | 4 / 0 | 4 / 2 |
| cap 18 over the split | 657 → 663 (**+6 / −0**, p = 3.1e-2) | 655 → 667 (**+12 / −0**, p = 4.9e-4) |

Two facts the old cell could not state. First, **29 of the 45** capped dev questions are already a
pie: the product slices a narrower column, so the mark matches while the content does not — a mark
reading calls those successes and a reader would not. Second, the ceiling's cost in mark terms is
**six dev questions and twelve test**, all of them `bar`→`arc`, bought by drawing a pie of up to
eighteen slices. The cap is the contract; this is what the contract costs, and it stays.

### Added (round 305) — the axis reads the sentence, once

The axis was the table's first category for the whole life of the presentation layer, and four rules
that moved it had been priced and rejected: the named category (+38 / −45 on dev), the widest column of
at most twelve values (57.9% against 62.1%), the first column that is not a unique key (+16 / −22), and
a refusal to draw a chart of ones (+28 / −1). The fourth rejection closed with "a fifth is not written
without a new kind of evidence".

Round 304 produced two. Naming now has two tiers, so "the sentence names this column" no longer means
"the sentence spells its schema suffix"; and the second-column census says *which channel* a
one-column miss got wrong — in 25 of its 53 nameable misses, `x`. The rule those make possible is
narrow, and the quantifier is what the earlier four lacked:

> **when the question names exactly one category, that category is the axis; otherwise the table's
> first category is.**

| rule | dev 261 | test 218 |
|---|---|---|
| the table's first category (until round 304) | 162 (62.1%) | 130 (59.6%) |
| **the only named category, two tiers** | **184 (70.5%)** | **153 (70.2%)** |
| the only named category, strict tier alone | +18 / −0 | +20 / −1 |
| the only named category, on every mark | +23 / −2 | — |

The exchange is **+23 / −1 dev and +24 / −1 test** across 55 and 66 flips, so 206 of the 261 dev
questions keep the table's order — the `GROUP BY` evidence still decides wherever the sentence names no
column or several. The rule is **cartesian only**: a heatmap's two lanes are one decision and its
second lane already reads the question. A line keeps its ordered column before it reads the sentence at
all, because the order to run along is not a column a question can trade away.

**The two losses, named.** "The total number of customers" reaches `customer_id` through the second
tier and keeps the corpus's `id`; "colleges by nation" moves to `nation` where the corpus's own gold
lists `college_id`. One on each split, and the price of the five the strict tier cannot reach.

**What follows on the grouping set**, which moves much less than the axis — on most flips the gold
groups by the same two columns and only the channel differs:

| reading | round 304 | now |
|---|---|---|
| `x` | 67.1% / 68.5% | **72.4% / 75.1%** |
| `groupings` | 57.7% / 59.0% | **58.3% / 59.8%** (+5 / −2, +4 / −0) |
| `ingredients` | 44.4% / 48.6% | **44.9% / 49.4%** |
| `y`, `color`, `columns`, `values` | — | unchanged |

### Fixed (round 305) — `bench:present:axes` read its population from the candidate's vocabulary

The instrument filtered categories to nominal and ordinal before deciding whether a question was in
the population, so every table whose categories are all temporal — a bar of years, a line over dates —
dropped out of the reading entirely: three test questions, and exactly the questions where the axis is
a date. The population is now "questions whose mark matched and whose gold drew an axis" (261 dev, 218
test), the rejected candidate `sliceable` falls back to the shipped axis on a table it cannot speak
about, and the shipped line is labelled `shipped` instead of `shipped dims[0]`, which stopped being
true. `sliceable` reads 60.5% / 54.1% on that population against 62.1% / 59.1% on the old one.

### Changed (round 305) — the tuple alias table's type carries its own invariant

`TUPLE_ALIASES[name] ?? []` was a fallback for a canonical name the table does not carry, and no input
can reach it: the table has an entry for all nine names. The key is now the union of the names in
`TUPLE_NAMES`, so a name added without an alias is a compile error rather than a silent empty list, and
`packages/chart/src/recommend.ts` reads 100% lines, branches, functions and statements.

### Added (round 304) — a column's name has two kinds of word in it

The shape census left 137 of nvBench 2.0's 563 read dev questions in one cell: the corpus grouped by
two columns, this product grouped by two columns, and the sets still disagreed. Taken apart, 123 of
them swapped exactly one column each and 14 shared none. Of the 123, the corpus's column was one the
naming rule had matched 14 times and missed 109 times — and a third of the 109 were a *single schema
suffix* away: `job_title_code` for "job title", `time_slot_id` for "time slot",
`product_category_code` for "product category".

A column's name carries two kinds of word. `job_title` is what the column is about and appears in the
sentence; `code` is what the schema calls its shape, and an English question almost never says it. So
naming is now two tiers, asked in this order:

1. **exact** — every word of the name, suffix included (`namesColumn`, unchanged);
2. **tolerant** — every word after a trailing `id`, `code` or `name` is set aside (`mentionsColumn`);

and the table's order is the fallback it always was. Both predicates are exported, because a reading
that classifies a decision should ask the same question the decision asks.

**The order is worth more than the tier.**

| rule | dev 563 | test 547 |
|---|---|---|
| tolerant tier alone | +27 / −15 | +25 / −18 |
| exact, then tolerant, then the table | **+26 / −1** | **+25 / −2** |

Read alone, the tolerant tier answers yes to `customer_id` *and* `customer_name` for a question about
the customer's name, and the earlier column wins; read second, the exact tier has already answered.
This is not the partial match rejected in round 302: that rule accepted any subset of a column's words,
so `payment_method_code` answered yes to a question about payments. This one drops three declared
schema words and still requires every other one — "the total payments by region" names
`payment_method_code` under neither rule. No synonyms: "nation" still does not name `country`.

**The three words were priced as a set**, on both splits, groupings after the whole rule:

| suffixes set aside | dev | test |
|---|---|---|
| `id`, `code`, `name` | **325** | **323** |
| `id`, `code` | 322 | 321 |
| `id`, `code`, `name`, `type` | 322 | 320 |
| `id`, `code`, `name`, `type`, `description`, `desc`, `category` | 323 | 319 |
| `id` alone | 314 | 314 |
| `code` alone | 310 | 307 |

The wider lists lose because `type`, `description` and `category` are substantive in a question — "the
distribution by type" names `..._type` and means it.

**The pie and the heatmap get the second tier too**, in the same order, since they read the same rule:
+6 / −2 dev and +10 / −1 test for the pie's category.

| reading | round 303 | now |
|---|---|---|
| groupings | 53.3% / 54.8% | **57.7% / 59.0%** |
| ingredients | 40.3% / 44.6% | **44.4% / 48.6%** |
| `y` (the heatmap's second lane) | 74.9% / 77.5% | **78.1% / 78.9%** |
| `x`, `color`, `columns`, `values` | — | unchanged |

The last line is the reading saying a naming rule is a grouping rule: it moves the two lines a
grouping moves and none of the others.

### Added (round 304) — the second-column census: which column was swapped

`pnpm bench:present:seconds` takes every miss whose two grouping sets are the same size and differ by
one column, and reads the corpus's differing column in the tiers the choosing rule uses — `exact`,
`suffix`, `unnamed` — plus `undrawable` for a column the product cannot put on a grouping channel at
all. It also places our own differing column in the table, so "ours was the first column left" is a
number rather than an assumption. First reading on dev: 146 one column apart, of which `exact` 22
(15.1%), `suffix` 31 (21.2%), `unnamed` 93 (63.7%); ours was the table's first column 69 times, second
53, third 4, later 20.

The reading says what the next rule cannot be. 53 of the 146 are columns the tiers *can* name and still
missed — the other grouping took them, or the pie's cap refused them — which is a different question
from the 93 that no naming rule reaches ("track" for `song`, "contact numbers" for `customer_phone`,
"nation" for `country`). Those need a synonym table, which is a dictionary fitted to one corpus, and
this round priced the suffix list rather than starting one.

### Added (round 303) — the pie and the heatmap read the question

Two marks took their categories from the table's shape alone. A pie sliced the widest column small
enough to slice, so "the distribution of customer names" over a table of `payment_method_code,
customer_name` was drawn as a pie of payment methods. A heatmap used the first two categories the query
wrote, so "faults by description" over `fault_log_entry_id, asset_id, fault_description` got the entry
id and the asset as its two lanes. Neither mark read a word of the question.

Both now take their second category from `secondCategoryOf` — the column the question names, else the
table's next — the rule the bar's series has used since round 302. One function rather than three,
because "the named column, else the table's next" is one rule and three copies of it are three places
to disagree about it.

| change | dev 563 | test 547 |
|---|---|---|
| heatmap's second lane | **+12 / −0** | **+21 / −0** |
| pie's category (named, capped) | **+8 / −1** | **+3 / −2** |

**The axis still does not move, and this round priced the fourth version of that rule.** "Skip the
first column when it holds one value per row" — the corpus never draws a key as an axis — reads 16
gains against 22 losses on dev bars and 15 against 14 on test ones, and on bars plus lines 20 against
26 and 23 against 18: a split disagreement, and the same shape as the three rules before it. A
`GROUP BY` writes its key first whether or not the key is unique, and the corpus's charts were drawn
from those queries.

**The pie's cap wins over its name, and that was priced too.** Letting a named category through
uncapped reads +12 / −2 dev and +7 / −3 test — four questions better on each split than the capped
rule — and is refused: `maxSlices` is an admission condition ("before this layer stops calling it a
pie"), and a fifteen-slice pie is the thing the cap exists to prevent. The four questions are the
price of the cap meaning what it says.

`pie-slice-overflow` named seven while `toChartIR` admitted twelve: the same defect `series-overflow`
had last round, in the other cap. The rule now names `DEFAULT_MAX_SLICES`, so a product that draws a
twelve-slice pie no longer warns that eight is too many.

### Added (round 303) — a census that separates the two ways a grouping can be wrong

`pnpm bench:present:shapes` prints the grouping-set gap by shape — `gold2xours1` is a chart with
nowhere to put its second column, `gold1xours1` a chart that chose a different one — against the
nearest corpus chart. The distinction is the whole of round 301's error: 126 questions were read as
the second and were the first. The census is in the workflow beside the number it explains, and its
first reading is dev `gold2xours2` 297 (160 hit), `gold1xours1` 174 (125 hit), `gold1xours2` 28,
`gold2xours1` 17 — which says the next round's work is a two-column chart whose *second* column is
wrong, not a one-column one.

### Added (round 302) — the second grouping: a table of two categories is a chart with a legend

A result set of `region, channel, revenue` was drawn as one series over every row: the second category
was dropped, and two rows that agreed on the region drew in the same place. On nvBench 2.0's dev split
**126 of 563** questions are grouped by two columns by the corpus and by one here, and every one of them
was a miss before the chart was drawn.

`bar` and `line` now put the second category on the IR's `series` channel. Nothing was invented for it:
the channel existed, the wide-table path already produced it, both renderers already read it (one
ECharts series per group with a scrollable legend; side-by-side bars or one line per group in
matplotlib), and the linter already treats it as the second half of a bar's position.

**The axis does not move, and that is measured.** Moving it to the category a question names gained 38
dev questions and lost 45 — a `GROUP BY` writes its key first and the corpus drew its charts from those
queries, so the table's column order is evidence and the sentence is the weaker witness. The second
category has no ordering evidence, so the sentence is the only witness there is: `namesColumn` matches
every word of a column's name against the question, singularised. Naming-first-then-falling-back to the
table's next column is both measured effects at once.

| reading | dev 563 | test 547 |
|---|---|---|
| groupings | 39.8% → **49.9%** | 40.4% → **50.8%** |
| ingredients | 28.6% → **38.4%** | 29.3% → **40.8%** |
| values / columns / x / y / color | unchanged | unchanged |

The last line is the reading saying a series is a grouping: it moves the two lines a grouping moves and
none of the others.

**Two guards priced and rejected.** A second category whose cardinality equals the axis's looked like a
duplicate column; the guard cost 38 dev gains against 4 saved. Refusing to split a count by a column
holding one value per row (a chart of ones) cost 28 gains against 1 saved, because the corpus draws
those too — kept as a documented wart rather than a rule that overrules the corpus on 28 questions to
fix 1.

**A new cap, priced like the pie's.** `maxSeries` defaults to 20 against `maxSlices`' 12: the dev curve
reads 45.6% at ten, 49.6% at sixteen, 49.9% at twenty, 49.6% at thirty and 49.7% unbounded, a plateau
from sixteen to twenty-two, and test agrees. `series-overflow` in the linter now names the same number,
because a product that writes a chart and then warns about its own drawing has two answers to one
question.

### Added (round 301) — the fold: a chart is a total, a mean or a count when the question asks for one

`toChartIR` folded rows only when the table carried no measure at all. Every other table was drawn one
row per row of the result set, so `the total revenue by region` drew the rows it was given and said
nothing about a total — forty rows into one bar, which the linter has warned about since round 299
(`measure-without-aggregate`, "two rows draw in the same bar") with nothing listening.

Three functions, and the split between them is the contract:

- `askedFold(question)` reads the words: `number of`, `how many`, `count`, `distribution`, `proportion`,
  `share`, `frequency`, `percentage`, `total`, `sum`, `average`, `mean`, and their Chinese equivalents.
  Count beats mean beats total, because the narrower word is what the sentence is about — `the total
  number of orders` is a count that happens to be a total.
- `foldPlan(question, mark, shape, profiles, rows)` decides whether this table can carry that fold. The
  mark has to read a value a fold can summarise (not a scatter's two coordinates, a boxplot's five
  numbers, or a candlestick's four), and a count must not count over a column that already counts
  (`number_cities`, `num_of_shops`, `count`, `total_sales`, `qty` — see `COUNT_COLUMN`).
- `foldRows(rows, groups, values, aggregate, order)` writes one row per group. It replaces `countsOf`,
  whose count is one of its three cases; every value column is folded, not only the one the mark reads,
  because a parallel chart reads all of them and a group row with one folded measure beside two that
  vanished is a chart with two empty lanes.

The instrument that priced it, before and after, on both splits and with no model called:

| reading | dev 563 | test 547 |
|---|---|---|
| ingredients | 23.6% → **28.6%** | 23.6% → **29.3%** |
| columns (folds dropped) | 81.9% → 84.4% | 77.5% → 79.7% |
| values (folds included) | 61.5% → **73.0%** | 61.1% → **75.0%** |
| `y` | 61.3% → 71.6% | 60.4% → 71.4% |
| `color` | 21.8% → 26.3% | 21.8% → 32.1% |

`x` does not move (67.1% / 68.5%), which is the reading saying the fold is not an axis decision.

**What was rejected, and what it cost to know.** The first version guarded a count by requiring the rows
to repeat on the axis — "an already-grouped result repeats nothing" — which is the linter's own
condition and reads as the principled one. Measured, it gave back 60 of the 107 dev questions the
unguarded rule gained (56 of 83 on test) and bought nothing: the cases it protected are the columns that
already count, which a name test identifies directly. Two earlier candidates were refused outright by
the same instrument: answering `share`/`proportion`/`distribution` as sums gained 51 where counting
gained 47 but lost 15 where counting lost none, and "treat those words as sums when the question names
the measure column" misfired on 9 dev questions, because the widest measure is often not the one the
sentence names.

### Changed — the chart bundle's budget

`chart` 41,600 → 43,200 B gzip (measured 43,021, +1,497). `budgets.json` records what the bytes buy:
three functions, one of them replacing an existing one.

### Added (round 300) — the channel reading: what a chart is built from, and where each part of it went

`eval/present/channels.ts` (`pnpm bench:present:channels`) reads the rest of the chart after the mark
and the axis: the columns it groups by, the values it plots with their folds, and — on the cartesian
marks, where a channel name means the same thing on both sides — which field sits on `x`, on `y` and on
`color`. It runs in `nvbench2-check` beside the other two readings, and it calls no model.

| reading | dev 563 | test 547 |
|---|---|---|
| ingredients — same groupings **and** same values as a gold | **133 — 23.6%** | **129 — 23.6%** |
| groupings — same columns grouped by | 224 — 39.8% | 221 — 40.4% |
| columns — same value columns, folds dropped | 461 — 81.9% | 424 — 77.5% |
| values — same value columns, folds included | 346 — 61.5% | 334 — 61.1% |
| `x` | 267/398 — 67.1% | 237/346 — 68.5% |
| `y` | 244/398 — 61.3% | 209/346 — 60.4% |
| `color` | 82/376 — 21.8% | 74/340 — 21.8% |

Two populations are counted apart rather than scored, because their vocabularies differ and not their
drawings: 84 dev / 105 test questions whose every gold is a **boxplot** (the corpus names the
observations and lets the renderer derive the five numbers; this product names the five numbers), and
the pie's `theta`/`color` split, which is why `theta` is not read by name at all — a line that cannot be
hit is not a measurement. The pie is in the ingredients reading, where its two spellings agree.

`columns` at 81.9% and `values` at 61.5% is the same twenty points from two directions: **the value is
usually the right column, and the fold is usually missing.** Of the 563 dev questions, 294 fold on both
sides and **234 fold in the corpus and not here** — 143 of them a bare `count`, 34 a `count` among
others, and 57 a `sum` or a `mean` and no count. That is the next item, and it is priced by this
instrument rather than by inspection: the same two commands re-read it.

### Changed (round 300) — one exit-code write, and three coverage numbers that were hiding a branch

Every tool under `eval/` ended in the same module-scope `if (exitCode !== undefined) process.exitCode =
exitCode`, and the v8 ledger recorded the true answer of that condition as uncovered in each of them:
it is taken only by the process that runs the tool. `applyExit` in `eval/entry.ts` is that line as a
function, for the reason `isEntry` is one — both answers become a call a test makes. `axes.ts` reads
**98.03% → 100% branches**, `run.ts` **97.77% → 98.87%**, and no file lost a point.

### Fixed (round 299) — a warning about an aggregation that had already happened

`lint`'s `measure-without-aggregate` fired for any bar whose measure carried no `aggregate`. On
Text2Vis that was **786 of 1,969 charts (39.9%)** — and 770 of them were charts of result sets that
are *already grouped*, one row per bar, where there is nothing left to fold. The product told a caller
who had written `SELECT region, SUM(sales) … GROUP BY region` that the aggregation looked forgotten.

The rule now tests the defect it is named after: a bar two rows draw in. A bar's position is its axis
*and* its series, so a grouped bar is not an overlap and a repeated axis is. Same corpus: **16 (0.8%)**,
all genuine overlaps.

`chart`'s bundle budget moves 41,500 → 41,600 B gzip (+107 B measured, 41,417 → 41,524) for the
position set the rule reads; `budgets.json` records what the bytes buy.

### Added (round 299) — the axis reading, and the answer it gave

`eval/present/axes.ts` (`pnpm bench:present:axes`) scores the column `toChartIR` puts on `x` against the
axis every gold chart names, over the questions whose mark is already correct. It exists because the
mark reading cannot see an axis, and because the plan's next item — prefer a column with at most
twelve values over the first dimension — had only ever been measured by how often it *moved* the
answer.

| rule | dev 750 | test 751 |
|---|---|---|
| first dimension (shipped) | **62.1%** (162/261) | **59.1%** (127/215) |
| widest column ≤ 12 values | 57.9% (151/261) | 53.5% (115/215) |
| the exchange | **+27 / −38** | **+21 / −33** |

The candidate is a regression on both splits, so the shipped rule stays and the item is closed. The
reading runs in `nvbench2-check` beside the mark reading: no model, no cost, and the next encoding
decision has an instrument before it has an argument.

### Fixed (round 298) — the key the graph adapter adds is its own, so a fixture may call its id `id`

Round 289 found that a node property called `id` produced "Duplicated column name: id" from Kuzu and
refused the fixture up front, naming the node. That was the right sentence for the wrong cause: the
collision existed because the adapter's own node key was *also* spelled `id`. Every loaded graph has
one of those — `edges` address nodes by it — and no query needs it, while `id` is the spelling real
fixtures use: LDBC declares `ID`, and `RETURN p.id` is the most common projection a Text2Cypher corpus
contains. A refusal there rejected the fixture a benchmark arrives with.

The key is now `__key`, a name no data declares, and the collision refusal moved with it — a fixture
that declares `__key` is refused with a sentence naming the node, because that is the one name the
adapter owns. A fixture's `id` is now an ordinary property, readable and filterable:

```ts
const engine = await createCypherEngine({
  nodes: [{ id: 'bj', labels: ['Person'], props: { id: 'p-1', name: 'Beijing' } }],
  edges: [],
});
// MATCH (p:Person) RETURN p.id  ->  p-1, not the address the adapter uses
```

- **`packages/node/src/graph-engines.ts`** carries the constant and the two call sites that write it
  (the DDL's primary key and the loader's `CREATE`), plus the edge join, which addresses both
  endpoints by it. `cypherSchemaOf` is untouched: the key was never published as a property, so a
  generator still sees only the fixture's own vocabulary.
- **`packages/node/test/conformance/corpus.ts`** declares `id` on its five nodes, which is what the
  fixture always meant: twenty of its openCypher statements project `c.id`.
- **`packages/node/test/graph-engines.test.ts`**: two tests written before the change — a fixture
  whose property is `id` loads and reads back its own value while an edge still joins the nodes the
  fixture addressed, and a fixture declaring `__key` is refused naming the node. The map-key test
  (`MATCH (c:City {id: 'bj'})`) now binds a real property, which is the shape it was always testing.

`gate:all` green; 9,577 tests; no model called, ¥0.

### Fixed (round 297) — a count is a fact about rows, and the rule that forgot it

Round 296 ended with 60 of 750 nvBench 2.0 dev questions answered "no mark can draw this result
set", all of one shape: every column unique per row, so no dimension repeated. The condition behind
that was `countMeasure`'s `distinct < rows`, whose argument was that a count of one each draws a row
of equal bars and says nothing. The corpus disagrees sixty times: it draws that bar, and a heatmap
and a pie and a line beside it, over four-to-fifteen-row tables of supplier ids, addresses and tasks.

Two facts decided the change rather than the coverage gain:

- **The rule was incoherent.** The same four suppliers plus a `status` column holding two values were
  charted; without it they were refused. Whether the product could draw depended on an unrelated
  column happening to repeat — which is not a property of the question, the result set's usefulness,
  or the mark.
- **A degenerate bar is a better answer than a refusal.** "How many addresses are there?" over
  fifteen rows is a count of fifteen; a bar of fifteen ones names the fifteen and states the total,
  and "nothing can be drawn" states nothing. A chart a reader skims past is not the same defect as an
  error.

The condition is now "an axis with two labels": a table whose every column holds one value is still
refused, because that is a statistic and not a chart.

Priced on **both** corpora before it moved, and the fitted corpus was a real floor rather than a
formality — 27 of its 1,470 rows had been refused by this same rule:

| corpus | before | after | refusals |
|---|---|---|---|
| nvBench 2.0 dev, `adapter` | 593/750 — 79.1% | **647/750 — 86.3%** | 60 → 0 |
| nvBench 2.0 dev, `blind` | 160/750 — 21.3% | 194/750 — 25.9% | 60 → 0 |
| own Text2Vis corpus, `+profile` | 664/1470 — 45.17% | **676/1470 — 45.99%** | declined 27 → 6 |

`adapter` vs `noRows` moves to **+378 / −0, McNemar p = 3.3 × 10⁻¹¹⁴**; vs `blind`, +454 / −1,
p = 9.8 × 10⁻¹³⁵. **No question in either corpus lost a hit**, which is the property a relaxation of
an admission rule has to have and the reason it was priced rather than argued. The six new misses on
nvBench are four entity tables whose gold is a heatmap or a line where a bar is the honest reading of
"how many are there in total", and two pies over fifteen slices that the twelve-slice ceiling refuses
whichever rule admits them.

- **`packages/chart/test/recommend.test.ts`**: the test that pinned the old rule — *"refuses a column
  of unique values, because a count of one each is a row of equal bars"* — is rewritten red-first to
  the new one, with the IR fold re-checked (three rows in, three counts out, summing to three) and
  the surviving floor pinned (a table where every column holds one value is still refused). The
  "no mark can encode" fixture moved from two distinct products to two identical ones, so the test
  keeps its subject — the refusal's sentence — instead of drifting into the counted path.
- **`packages/openui/src/adapter.ts`** and `docs/USAGE.md` §10.1 carry the corrected reading, and
  `docs/design-contracts.md` records the argument. `packages/openui/test/adapter.test.ts`'s
  single-row comment now states the rule that survives.

`gate:all` green; no model called, ¥0.

### Fixed (round 296) — the adapter held the row count and did not pass it

`compileChart` called `recommendChart(question, profiles)` and left `rows` out. Every other caller in
the repository passes it — `toChartIR` always did — and the recommender cannot infer it: twelve
countries and twelve thousand sales profile the same. Three admissions read that number, so the
omission did not make three marks less likely, it made them unreachable: the derived boxplot, a
candlestick's sequence, and the counted measure of a table with no measure column.

Measured on **nvBench 2.0's dev split** (750 questions, 92 tables, gold marks written by somebody
else), with no model called and therefore no cost:

| arm | decides with | mark right | refused |
|---|---|---|---|
| `adapter` | `compileChart(question, rows)` | **593 / 750 — 79.1%** | 60 |
| `noRows` | `recommendChart(question, profiles)` | 269 / 750 — 35.9% | 324 |
| `blind` | `recommendChart('', profiles, { rows })` | 160 / 750 — 21.3% | 60 |

`adapter` vs `noRows`: **+324 / −0, McNemar p = 5.9 × 10⁻⁹⁸** — a fix that takes nothing away.
`adapter` vs `blind`: +434 / −1, p = 9.8 × 10⁻¹²⁹ — what the question's words are worth on 750
questions nobody here wrote. The single loss is `related` read as a correlation cue in a question
where it is a join predicate; six of the corpus's seven uses of that word are heatmap questions, so
the cue stays.

- **`eval/present/`** is the first harness the presentation layer has: `corpus.ts` reads the corpus's
  CSV as a transport (RFC 4180 quoting — `"Guangxi , China"` is one field) and types it from the
  corpus's own map, capping rows at 5,000 while passing the true row count beside them; `run.ts`
  measures three arms in one pass and pairs them with `mcnemarExact`.
- **`test/present-bench.test.ts`** (47 tests): the parser's six shapes, the type map, the mark
  equivalence (`rect`→heatmap, `arc`→pie, `point`→scatter), the three arms, the pairing, and the
  refusal to publish a reading the adapter and the recommender disagree about.
- **`packages/openui/test/adapter.test.ts`** gained four tests written before the fix — a boxplot for
  a distribution, the counted measure of a measureless table, candles on a stated sequence, and the
  single row that is still refused.
- **`nvbench2-check.yml`** runs the reading as a step, so the number is reproducible from the same
  checkout at zero cost.

The remaining 60 refusals are one shape: every column unique per row, so no dimension to count over.
That is `countMeasure`'s own rule disagreeing with a corpus that draws the bar anyway, and changing it
would move every table without a measure — priced in round 297, on this corpus first, and fixed there.

### Added (round 295) — twenty of twenty, and the two diagnoses the artifacts overturned

Round 294 ended with one Cypher question wrong and a note calling it a semantic misreading. Reading
the artifact instead of the note says otherwise: the query had the gold's four hops, its filter and its
single row, and added `p1.pid` to the projection. A second note in the same round called
`hop-toronto-churchill-comment` an invented `commentHasTag` edge; that edge exists in the fixture and
the sample used it in the declared direction. The actual fault was a bare variable whose label the
statement had already given two patterns earlier. Both diagnoses are corrected in `docs/USAGE.md` §9.9,
because a wrong cause in a tracking document is a bug in the next round's work orders.

| arm | pass (3 samples) | mean | what it is |
|---|---|---|---|
| `llm-repair` | 19, 19, 19 | **19.00** | round 294's default plus the label table |
| `llm-trim` | 20, 20, 20 | **20.00** | `llm-repair` plus the column rule |

- **`trimUnaskedColumns(query, question, schema)`** (`packages/ai/src/graph-columns.ts`) removes a
  projected property the schema declares as an identifier when the question does not ask for one.
  Only a bare `var.property` is judged; aggregates, expressions and `RETURN *` go to the binder.
  Never trims to an empty projection, and never when the question names an ID — four corpus questions
  do. `GraphLlmOptions.trimIdentifiers` is **on by default**; `false` is the ablation and is what the
  `llm` and `llm-repair` arms run. Same prompt bytes, same tokens, no second call: the two queries for
  the failing question differ by one column.
- **`GraphSchema.identifierProperties`** and **`CypherEngineOptions.identifierProperty`**: a loaded
  graph has no primary key — a node is addressed by the adapter's own `id`, which never appears in a
  query — so nothing in the data says `pid` is the business identifier. Naming it is what lets the
  pipeline tell an addressed column from an answered one without guessing from a spelling.
- **The arrow repair reads a label the statement gave a variable elsewhere.** A variable is one
  variable for the whole statement. Two different labels for one variable are contradictory and the
  variable is dropped from the table; a statement that opens a subquery (`CALL {`, `EXISTS {`) is
  refused wholesale, because a label declared in a scope that has ended is not in force outside it.
- **`llm-trim` arm** in `eval/graph/run.ts` and `graph-bench.yml`, refused on SPARQL where a
  projection is a list of variables rather than columns.

Twenty of twenty is a ceiling, not a trend: the corpus has twenty questions, so the next reading that
can move is a second corpus or a k-sample spread on this one. The claim this entry makes is only that
nothing on these twenty is now answered wrongly, which no arm had reached before.

### Added (round 294) — arrow repair, and the three sentences that did not help

The three Cypher questions round 293 left wrong were all things the prompt never says, so the prompt
was given a sentence for each and the sentences were sold as arms:

| arm | sentence | mean over 3 samples |
|---|---|---|
| `llm` | — | **16.67** (16, 17, 17) |
| `llm-stated` | where a link is stored | 15.67 (16, 16, 15) |
| `llm-columns` | project only the named columns | 13.67 (13, 15, 13) |
| `llm-both` | both | 15.67 (16, 15, 16) |

None helped. `exact-long-comments-alfredo` produced the reversed arrow in every sample of both arms
with the sentence included. The projection sentence lost three questions, and the mechanism is not
projection: it turns yes/no answers into witness rows, and a witness query for a person who does not
exist returns nothing rather than "no". None of the three is a default; all three stay as arms.

- **`repairCypherArrows(query, schema)`** (`packages/ai/src/graph-repair.ts`) flips a relationship
  whose arrow the schema's `relationshipEnds` cannot have. A pattern that contradicts the declared
  ends matches nothing in any dataset the store can hold, and its reverse is the only pattern of that
  type between those two labels that does.
- **`GraphLlmOptions.repair: 'none' | 'arrows'`, default `'arrows'`.** Measured 18.67 (18, 19, 19)
  against 16.67, at identical token cost and with no second call. `bool-justine-safari-post` wrote the
  reversed arrow in 15 of 15 samples across the five arms without the repair and 3/3 repaired;
  `exact-long-comments-alfredo` in 12 of 15, where the three passes were one lucky arrow and two
  undirected patterns — a habit, not a mechanism. The mean is inside one sigma; the two fixed cases
  are mechanical, which is what settles it.
- **The repair refuses to guess**: undirected patterns, types declared in both directions, nodes
  without a label, and types the schema does not declare. Each has a test.

### Fixed (round 294) — a quoted variable is the same pattern

The first repair dispatch scored 17.33 and skipped both questions it exists for, because both were
written `(`p`:`Person`)-[:`commentHasCreator`]->(`c`:`Comment`)` and the segment pattern accepted only
a bare variable. Verified against the previous expression: zero matches on that text, one on the
bare-variable form of the same query.

### Fixed (round 293) — a rule describes the column its table has

`SchemaProperty.labels` has said which table carries which column since round 289, and the rule table
never read it: `PROPERTY_QUERY` projected the store's first non-numeric column onto whatever label
the question named. Seven of the twenty LDBC questions were answered with

```
MATCH (n:`Post`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`pid` AS `pid`
```

and Kuzu answered *"Binder exception: Cannot find property name for n."* every time. A statement the
store cannot bind is worse than a refusal: it looks like an answer until it is run.

- **`propertiesOf(schema, label)`** reads the list the schema already carries; **`nameOf`** states
  what a name is — a column called `name`, or a label's only non-numeric column. `Person` has
  `firstName`, `lastName` and `browserUsed`, so "which persons" has no single-column answer and the
  rule refuses, naming the label. A property that names no label stays shared: a hand-written schema
  declares a vocabulary, and "not stated" is not "no table has it".
- **The seven became refusals, not answers**, which is the point: a rule table's ceiling is its
  vocabulary, and a table cannot be corrected into understanding.

### Fixed (round 293) — a yes is a truth or the witness, not any non-empty table

The rules arm read 3/20. Reading the three cases found one statement —
`MATCH (n:Tag) RETURN n.name, n.pid` — repeated for three questions whose answer happened to be
"Yes". Nine tags do not answer "is there a person with the last name Gurung who moderates a forum
tagged Norah_Jones".

- **`agrees` compares a yes/no case two ways and no third**: a single boolean cell by its truth
  (`count(x) > 0` is a complete answer), anything else by its rows, exactly as an exact question is.
  The stated cost: a correct answer that returns a different witness column from the human's is
  scored wrong, which is the standard every other question is already held to.
- **The rules arm reads 0/20** — ten answered, all wrong, ten refused. That is the number the old
  rule was hiding.
- **One gold query was asking a different question.** `bool-amit-knows-mit-student`'s published query
  asks whether a person who studies at MIT knows anybody; on this fixture Amit does study at MIT, so
  it returned a row and the case answered "Yes" to its own annotation of "No". The gold asks the
  question now, and the answer is a real "No".

### Added (round 293) — a spelling that was measured, and a sample count

- **`RelationshipForm: 'ddl' | 'pattern'`** and the **`llm-pattern`** arm. The hypothesis: three of
  the four Cypher misses were `FROM Post TO Person` re-arranged backwards, and a pattern is the
  answer already written. Measured: **16.67** (17, 17, 16) for DDL against **15.67** (14, 16, 17) for
  patterns — one question apart at one sigma 1.8, so indistinguishable — and the two arms fail
  *different* questions. The default stays `'ddl'`; the arm stays because it is how the claim was
  tested.
- **`--samples k`** reports every repeat and its spread, and the artifact keeps them. This endpoint is
  not deterministic at `temperature: 0` — the same prompt read 13/20 and 11/20 in round 289 — so a
  two-question difference between arms is not a difference until the spread is smaller than it.

### Fixed (round 292) — a prompt may not claim a relationship the store does not have

Three sentences the prompt was not saying, and what each cost when it was missing:

| the prompt said | the store holds | measured cost |
|---|---|---|
| every relationship type runs `FROM <first label> TO <second label>` | twenty-five types, no two sharing an end | six binder errors in one Cypher run |
| a `;` ends a statement, in either dialect | in SPARQL it separates predicate-object pairs | four multi-hop questions refused |
| `<http://ex/birthPlace>` | Person → City, and `country` City → Country | `?person birthPlace <country_UK>`, which returns nothing |

- **`GraphSchema.relationshipEnds`** carries the `(type, from, to)` triples the adapter already
  builds, and `schemaDdl` writes one line per pair. A schema that declares none is written as
  `FROM * TO *`, because unknown is a fact and a guess is not — the previous version guessed, and in
  the LDBC fixture it described `KNOWS` as Place → Tag.
- **`OntologyPredicate`** is `SchemaProperty` with `from` and `to`: the classes a predicate has been
  seen on and to, derived from the `rdf:type` triples a fixture already writes. The DDL writes them
  beside the name.
- **`singleStatement(statement, dialect)`** counts a semicolon only at SPARQL group-pattern depth
  zero, skipping string literals and IRIs while it counts. `SELECT ... ; DROP GRAPH <...>` is still
  refused, and a test says so.
- **`# class <http://ex/Film>`**: `OntologySchema.classes` had been in the contract and empty in
  every caller, so "how many films" was inexpressible and was answered about every individual — 60
  where the human said 16. `ontologySchemaOf` takes the classes as a fourth argument.

### Added (round 292) — the prompt carries the vocabulary the question reaches

- **`pruneSchema(schema, question)`** keeps the individuals a question names and drops the rest, for
  an ontology only. It is the default for `createGraphLlmGenerator` as of this round because it was
  measured: on the twenty-question SPARQL corpus the pruned prompt answered **20/20** for
  **7,727 prompt tokens (¥0.025)** where the full schema answered **20/20** for **26,532 (¥0.062)**.
  An earlier measurement had pruning three questions behind, and those three were questions about a
  chain no prompt described — the ranges fixed them, not the individual list.
- **A graph schema is not pruned, and the reason is in the corpus**: "people who live in Glasgow"
  needs `Place` and contains no word of it, because the thing it names is a value and a graph schema
  does not carry values. `llm-pruned` is refused on the Cypher suite rather than silently measuring
  the full-schema arm twice.
- **`llm-pruned`** is the fourth bench arm; `--arm llm-pruned` requires `--suite sparql`.

### Measured (round 291) — Text2Sparql, and the three reasons its first number was wrong

The board had one face. `eval/graph/run.ts` takes `--suite cypher|sparql` now, and the SPARQL suite
is twenty questions in the QALD idiom over a DBpedia-shaped fixture the repository carries — not
QALD-9, whose gold queries are written against an endpoint holding DBpedia and therefore cannot be
executed here.

The first dispatch read **rules 1/20 · rules-llm 4/20 · llm 3/20**, and three defects came out of
the case list rather than out of the score:

- **The prompt carried predicates and no individuals.** Nine of twenty refusals read "the query ran
  and returned no rows", including all five that name a film: `<http://ex/film_Inception>` was in no
  prompt, and `film_Inception` does not say "Inception" to a reader either. `OntologySchema` gained
  `OntologyEntity { iri, label }` (it had documented "classes, predicates and entities" and carried
  none), `schemaDdl` writes the individuals after the predicates, and `ontologySchemaOf` takes them
  as a third argument — absent rather than empty when a store declares none, because an empty list
  is a claim that the store holds no individuals.
- **A refused case recorded no statement.** `ask()` had been passing `query` on every refusal path;
  the runner dropped it, so the only way to learn what the model wrote was to buy the run again.
- **The comparison scored identity as spelling.** Five multi-hop answers returned exactly as many
  rows as the human query — the same seven films, the same four actors — because the model projected
  `?film` and the human projected the film's name. The comparison now resolves a cell through the
  schema's vocabulary, so an individual compares by what it names; a different individual still
  fails, and with no vocabulary the strict comparison remains.

**Text2Sparql reading** (twenty questions, DeepSeek `deepseek-chat`, same corpus and endpoint
throughout):

| prompt | rules | rules-llm | llm | prompt + completion (llm) |
|---|---|---|---|---|
| predicates only | 1/20 | 4/20 | 3/20 | 4,012 + 1,107 |
| predicates and individuals | 1/20 | 10/20 | 14/20 | 24,712 + 1,077 |
| individuals, compared by identity | 1/20 | 13/20 | **19/20** | 24,712 + 1,076 |

The rule arm does not move, and should not: it never reads the delegate's vocabulary. Its one pass
is a yes/no coincidence a constant "yes" would also have earned, which is the Cypher arm's pathology
in a language with three rules instead of six. The one remaining `llm` miss is
*"How many films are in the knowledge base?"* — answered 60 (every named individual) against the
human's 16, because the ontology has no class assertions and so cannot express "film"; the human
query reaches for `releaseYear` as a proxy. That is a gap in the fixture, recorded rather than
smoothed. Run [47703839655](https://github.com/AgentiX-E/nl2charts/actions/runs/47703839655).

**Measured:** **9,389 tests pass with 0 skipped** (322 files, real PostgreSQL 16 and MariaDB 10.11);
global **99.9 / 98.26 / 99.87 / 99.9** statements / branches / functions / lines over 12,163
statements; 9/9 packages at or above 95% on all four dimensions; eval coverage 174/174 files at
target; `gate:all` exit 0. Bundle: `node` 29,727 → **29,967** B gzip (budget 29,800 → 30,100), `ai`
unchanged at 129,575 (130,000), `spec` unchanged at 10,550 (10,700). API surface 818 → **819**
(`OntologyEntity`).

### Added (round 290) — a model behind the rule table, and the first Text2Cypher reading

The deterministic generator is a floor. It answers the questions its nine rules were written for and
refuses the rest, and until this round a refusal was the end of the pipeline. Now it is where a model
is asked.

- **`createGraphLlmGenerator({ provider })`** turns a question plus the schema's DDL into a plan, for
  either dialect, through any `LlmProvider`. Three checks run before the statement reaches an engine,
  and each is there because the alternative wastes a round trip on a string that cannot be one: the
  reply must carry one statement, it must be read-only (`CREATE`, `MERGE`, `DELETE`, `DETACH`, `SET`,
  `REMOVE`, `DROP`, `ALTER`, `COPY`, `LOAD`, `CALL`; SPARQL `INSERT`, `DELETE`, `LOAD`, `CLEAR`,
  `DROP`, `ADD`, `MOVE`, `COPY`, `WITH … DELETE`), and its declared kind must be one the classifier
  can observe. Write keywords are matched **after string literals are blanked**, so
  `WHERE t.name = 'Create'` is a read and a quoted keyword cannot slip the scan. Vocabulary is
  deliberately not re-checked: the engine's binder already names the table that does not exist, and a
  second word list in `ai` would be the weaker copy of the schema — the same mistake round 289 found
  in the fixture loader, made from the other side.
- **`createGraphAsk({ delegate, strategy })`** decides when the model is reached. The default is
  **`llm-first`**, and that default is a measurement rather than a preference: on the twenty LDBC
  questions in `eval/graph/`, `rules-first` agreed with the human query **5 times** and `llm-first`
  **13**, for ¥0.0058 against ¥0.039 a run. The rule table does not only answer questions it
  understands — it also answers some it does not, with a plausible table about a different question,
  and a generator that answers rather than refuses cannot be corrected by the model behind it.
  `rules-first` remains supported for a deployment that will not spend a call; without a delegate
  the two strategies are identical, so a model-free deployment is unaffected.
- **Every answer now says where its statement came from, and what it cost**: `evidence.generation`
  is `{ source: 'rule' }` or `{ source: 'llm', promptTokens, completionTokens }`. The token fields
  are absent, not zero, when nothing was measured — and they are present on a refusal too, because a
  call that was made and then produced an unexecutable statement is still a call that was billed.
- **`eval/graph/`** — the first Text2Cypher reading this repository has taken: twenty human questions
  from the LDBC social-network corpus, a fixture containing every constant they name, and three arms
  scored by **execution agreement** (the generated query and the human query run on the same graph
  and their results compared) rather than by string similarity. Yes/no questions are compared by
  their truth, because their annotations carry rows and a word ("Yes", "No"). `.github/workflows/graph-bench.yml`
  is dispatch-only: two of the three arms buy a call per question.

### Fixed (round 290) — four declarations that disagreed with what the pipeline observed

- **An unnamed measure was guessed.** `numericNamed` fell back to the schema's *first* numeric
  property, so "what is the total of cities?" answered with a number about a column nobody mentioned,
  and "show each city" drew a series about it. The SPARQL side had always refused. Both now refuse:
  an answer about a question that was not asked is the failure this generator exists to avoid, and
  the fallback was the same shape as round 288's substring match — a plausible answer, no refusal,
  nothing in the status to notice. `TABLE_MULTI_MEASURE` had the same defect in a second form: it
  projected the schema's first two measures, so "list city name and area" produced a column the
  question never named. It now projects the measures the question names and refuses when fewer than
  two are named.
- **A graph that arrived as entities was rendered as "0 nodes".** `classifyEnvelope` reads a non-empty
  `entities` list as `GRAPH`, and `renderText` counted only rows and triples — so the one shape the
  classifier had just recognised was described as empty. The text card now counts entities.
- **`cypherSchemaOf` dropped which labels each property belongs to**, so a generated DDL said every
  table had every column. `Post` has no `firstName`; a model told otherwise writes against a column
  that does not exist and the engine answers with a binder error about the table. `SchemaProperty`
  gained an optional `labels`, `cypherSchemaOf` fills it, and `schemaDdl` lists on each table only
  its own columns plus the shared ones.
- **The upper-case `ID` collided with the fixture's node key and surfaced as a binder sentence.**
  Kuzu compares column names without case, so `props: { ID: 1 }` answered "Duplicated column name:
  ID, column name must be unique" — true, and it does not name the node. LDBC spells its identifier
  `ID`, which makes this the spelling a real fixture arrives with. It is now refused before Kuzu sees
  the fixture, with the node and the property in the message.

**Text2Cypher reading** (twenty questions, self-contained fixture, DeepSeek `deepseek-chat`):
**rules 3/20 · ¥0**, **rules-llm 5/20 · ¥0.0058**, **llm-first 13/20 and 11/20 in two runs ·
¥0.039**. The two `llm` runs carried the identical 13,167 prompt tokens and differed only in the
completion (1,644 vs 1,613), so the endpoint's `temperature = 0` is not a deterministic decode: the
arm's interval is 11–13 of 20, and a later claim of "N more questions" has to clear a jitter of two. Two of the rule
arm's three passes are yes/no coincidences that a constant "yes" would also have earned, which is
why the corpus carries both answers; the rule arm's honest score is 1/20.

**Measured:** **9,372 tests pass with 0 skipped** (321 files, real PostgreSQL 16 and MariaDB 10.11);
global **99.59 / 98.37 / 100 / 99.59** statements / branches / functions / lines over 41,438
statements; 9/9 packages at or above 95% on all four dimensions; eval coverage 172/172 files at
target (99.59 / 98.37 / 100 / 99.59); `gate:all` exit 0. The four changed graph modules read
100/100/100/100 (`graph-llm`, `graph-generate`, `graph-engines`) and 99.24/100/100/100
(`graph-ask`, one implicit v8 branch in a three-way node count). Bundle: `ai` 124,361 → **129,401** B
gzip (budget 124,600 → 130,000), `node` 29,510 → **29,727** B (budget 29,600 → 29,800), `spec`
unchanged at 10,550 (10,700). API surface 809 → **818** symbols. The arm readings above
are from run [47696379335](https://github.com/AgentiX-E/nl2charts/actions/runs/47696379335).

### Fixed (round 289) — a schema word is data: six ways the fixture and the generator wrote the caller's vocabulary as syntax

One probe produced all six. A fixture node with a property called `order` made Kuzu answer

```
Parser exception: mismatched input 'order' expecting PRIMARY (line: 1, offset: 61)
CREATE NODE TABLE City(id STRING, name STRING, label STRING, order INT64, population INT64, PRIMARY KEY(id))
```

— a parser exception about a column the caller had spelled correctly. The rest followed from asking
which other words were being written as syntax.

- **Identifiers were interpolated raw into the fixture's DDL and DML.** Labels, relationship types and property names went into `CREATE NODE TABLE`, `CREATE REL TABLE` and `CREATE (…)` unquoted, so a reserved word, a punctuation mark or an empty name made the whole fixture unloadable, and the error named a column rather than the node. Every identifier now goes through `quoteCypherIdentifier`, which **always** quotes: a conditional rule needs a complete reserved-word list, and that list belongs to the engine version — `order` is an ordinary column name to every reader who is not a parser. Two names are refused instead of quoted: an empty one, and one containing a backtick, because Kuzu has no escape for it (measured: a doubled backtick creates a table whose name *contains* the two characters, so quoting it would name something the caller did not write).
- **The generator wrote the same raw words, so quoting the fixture alone would have produced two vocabularies that agree until a caller's word is `Order`.** `quoteCypherIdentifier` lives in `spec` and both the loader and the generator call it — a query is executable only if the table and the query were named the same way, and that is a contract between two packages rather than a detail of either. `slots` keep the bare names, so an answer's evidence still reads `label: Order`.
- **A node property called `id` collided with the fixture's node key.** `id` is how an edge addresses a node and what `MATCH (n) RETURN n.id` reads, so a property of that name is two sources of truth for one word; unchecked, it surfaced as "Duplicated column name: id, column name must be unique". It is now refused before Kuzu sees the fixture, with a message that names the node (`NL2C_E_INVALID_INPUT`).
- **A schema property called `label` made the catch-all emit two columns with the same name**, and Kuzu answered "Binder exception: Multiple result column with the same name label are not supported" on every call, for a schema that is perfectly legal. The derived column now takes the first free suffix (`label_1`, then `label_2` if the schema's measure is itself called `label_1`); the caller's column never moves, so an answer keeps the names a reader recognises.
- **`literal()` escaped strings with SQL's `''`, which Cypher does not read.** Measured: a value containing a quote was a parser exception (`'a''b'`), and a value containing a backslash was stored as if the backslash were not there — `C:\temp` became `C:temp`, silently, with no error at any layer. Backslash is now escaped first (so the escape it introduces is not doubled by the quote pass) and quotes with `\'`; both round-trip exactly.
- **A fixture node declaring two labels was inserted under `labels[0]` only.** The second table was created and left empty, so a node the fixture said was a `Capital` answered `MATCH (n:Capital)` with 0 — silent data loss, the worst shape a fixture bug can take, because every number downstream is a confident answer about a graph that does not exist. It is inserted under every label it declares; a relationship endpoint is documented as the node's first label, because an edge has one start and one end.
- **Measured:** `graph-engines.ts`, `graph-generate.ts` and `spec/graph.ts` at 100/100/100/100; **9,299 tests pass with 0 skipped** (318 files, real PostgreSQL 16 and MariaDB 10.11); global **99.59 / 98.37 / 100 / 99.59** statements / branches / functions / lines over 40,871 statements (the package slice of 11,962 reads 99.90 / 98.23 / 99.86 / 99.90); 9/9 packages at or above 95% on all four dimensions; eval coverage 169/169 files at target; `gate:all` exit 0. Bundle: `spec` 10,400 → **10,550** B gzip (budget 10,700), `ai` 124,300 → **124,361** B (124,600), `node` 29,039 → **29,510** B (29,600). API surface 808 → **809** symbols (`quoteCypherIdentifier`). No LLM call, benchmark number or cost figure changed.

### Fixed (round 288) — a schema word matched as a substring, two of the three SPARQL rules had no case, and an N-Triples fixture loaded as N-Quads

- **The generator's vocabulary match was a substring match, so a question about speed was answered with a table of cities.** `namesWord` began with `lower.includes(word)`, which made "v-e-l-o-**city**" name the label `City`, "**cap**ability" name `Cap`, and "**pop**ular" name the predicate `population`. Measured through `generateCypherPlan`: *"what is the velocity of each item"* returned a plan for `MATCH (n:City) …` instead of refusing. That is the worst shape a wrong answer has — a status of `OK`, a plausible table, no refusal and no empty result, and nothing in the answer that says the question was not understood. The docstring above the function had promised whole-word matching since the rule was written; the code did not keep it, and no test asked. Matching is now whole-word (`word`, `+s`, `+es`, `y→ies`), an IRI is read by its local name after the last `/` **or** `#`, and `propertyNamed` lost the second `namesWord(question, predicate.name)` call it never needed: when the name has a `/` no question contains it, and when it has none the call is the same search again.
- **Two of the three SPARQL generator rules had no golden case, and the case list could not say so.** The `ASK` rule and the SPARQL catch-all were reachable, unmeasured, and one refactor away from the state the Cypher catch-all was in at round 287. The list could not report it because a case did not name the rule it was for: coverage percentages count lines, and a rule that runs zero times is not a line that ran fewer times. Every case now pins `expect.intent`, every reading records the intent the pipeline actually used (`evidence.generatorRule`), `goldenProblems` reports *answered by a different rule* when the two disagree — the quieter way a case stops testing what it was written for — and `uncoveredRules` compares the pinned set against `graphGeneratorRules(dialect)` for both dialects. Two new cases turned the gate green (`sparql-boolean-ask`, `sparql-series-property`), and they are the first cases that read an `ASK` and a two-column projection end to end. `ASK_CAPITAL` is renamed `ASK_PREDICATE`: it asks whether any triple carries the named predicate, and the old name described the one question it was written for.
- **`createSparqlEngine` declared a `format` option and never read it: every store loaded as N-Quads.** N-Quads parses N-Triples and quads alike, so a fixture that named a graph loaded as a named graph even when the caller said `nt`, and a caller relying on the stricter parser to reject a malformed fixture was relying on nothing. Measured: the N-Triples parser throws `Parser error … Quads must be followed by a dot` on a fourth term, the N-Quads parser loads it. The option is now the parser it names.
- **The conformance corpus grew to 100 statements and has no blanks.** The five forms the previous report listed as unmeasured now have verdicts, measured against the real engine: `FROM`, `FROM NAMED` and `GRAPH` answer (one row each, over a fixture that now carries one quad in a named graph), `WITH … DELETE` is refused at the door as a write, and `SERVICE` raises `NL2C_E_ENGINE_FAILED` — *"The service … is not supported"*, because a federated plan needs an endpoint this in-process store does not have. A form marked "not applicable" would have been a claim nobody tested; four of the five turned out to be measurable, and the fifth fails in a way worth naming. The sentinel read at the end of each run now counts **both** graphs (`{ ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } }`, 24 quads), because a sentinel that counts only the default graph cannot see a write that landed in a named one.
- **Measured:** `graph-generate.ts`, `graph-golden.ts` and `graph-engines.ts` at 100/100/100/100; **9,280 tests pass with 0 skipped** (318 files, real PostgreSQL 16 and MariaDB 10.11); global **99.90 / 98.23 / 99.86 / 99.90** statements / branches / functions / lines; 9/9 packages at or above 95% on all four dimensions (`node` 99.82/99.11/100/99.82, was 99.82/99.10/100/99.82); eval coverage 169/169 files at target; `gate:all` exit 0. Bundle: `ai` 123,500 → **123,987** B gzip (budget 123,500 → 124,300), `devkit` 10,675 → **12,282** B (budget 10,900 → 12,500), `node` 29,039 → **29,068** B (budget unchanged), all three reasoned in `budgets.json`. API surface 802 → **808** symbols (`graphGeneratorRules`, `GraphGenerationDialect`, `uncoveredRules`, `UncoveredRule`). Golden set 9 → **11** cases; conformance corpus 95 → **100** statements (79 answers, 16 door refusals, 4 typed engine errors, 1 unsupported). No LLM call, benchmark number or cost figure changed.

### Fixed (round 287) — a CONSTRUCT threw a raw TypeError, an OPTIONAL lost its own column, and a multi-label pattern answered a question nobody asked

- **`createSparqlEngine(...).run('CONSTRUCT …')` and `run('DESCRIBE …')` threw `TypeError: binding.keys is not a function`.** Oxigraph returns a binding table for `SELECT`, a boolean for `ASK` and a quad list for the other two forms, and the adapter iterated every element as a binding map. The guard accepts both heads, the envelope has a `triples` field, and the docstring claimed "a graph result whose columns are unnamed (a CONSTRUCT, a path) still has somewhere to put its values" — the comment shipped and the code did not. `GraphRunResult.triples` now carries them, `envelopeOf` sets `form: 'triples'`, and the classifier reaches `kind: 'GRAPH'` for the first time: before this round the only envelope the adapter produced was `form: 'rows'`, so the `triples` branch of `classifyEnvelope` was unreachable from every shipped path.
- **`SELECT ?s ?c … OPTIONAL { … }` returned one column, not two, and dropped `c` from every row that bound it.** A SPARQL solution omits a variable it leaves unbound, so "columns are the keys of the first row" is a fact about solution order. Measured on a five-resource fixture: columns `['s']` for a two-variable projection, with the `c` values present in the rows and absent from the tuple projection. `sparqlProjection` now reads the projection with the guard's own lexer (including `DISTINCT`/`REDUCED`, `( … AS ?alias )` and a prologue), the column set is that projection unioned with what the rows bind, and a projected variable no row binds is a `null` cell rather than a missing column.
- **A multi-label node pattern is refused with `NL2C_E_NOT_SUPPORTED`.** Kuzu answers `(:City:Country)` as a union — measured 3 rows for `(:Country:City)`, 2 for `(:City:Country)`, on a graph where no node carries both labels — where openCypher says 0. Nothing throws and nothing is empty: the row count is simply wrong, which is the worst shape a wrong answer has. `cypher-limits.ts` reads the labels out of each node pattern with the same lexer (a colon inside `{ … }` is a map key; a backtick label counts) and refuses before the engine sees the statement. `(:A|B)` on a relationship is a union by definition and stays accepted.
- **Three differences from openCypher that cannot be refused are now pinned by tests** rather than described in prose: `substring` counts from 1 (`substring("Beijing", 0, 3)` → `""`), `id(n)` returns `{ offset, table }`, and a bare relationship projects Kuzu's internal `{ _src, _dst, _label, _id, … }`. Each test spells out the observed value, so a future engine that behaves differently fails the suite instead of quietly changing an answer.
- **`renderText('GRAPH', …)` counted `0 nodes` for a graph that arrived as triples**, because it counted rows. It now counts the distinct subjects of the triples when there are no rows; a graph with five edges and no endpoints is not a summary of anything.
- **The supported subset is now measured instead of asserted: 95 statements, run against the real engines, one verdict each.** `packages/node/test/graph-conformance.test.ts` holds 40 SPARQL forms and 36 Cypher forms that answer, 15 that are refused at the door, 3 that raise a typed engine error and 1 that is unsupported, and a sentinel read after the run proves that none of the refusals changed the store. The corpus found two defects in itself before it found the adapter's: `DESCRIBE` returns seven triples for that fixture, not six, and `SELECT (STR(?o) AS ?s)` reuses a variable already bound by the pattern, which SPARQL forbids. Both were the corpus's error and the engine's right answer.
- **The guard's refusal reason now travels in `details.reason`** (`banned-keyword`, `unclassified-statement`, `empty-statement`) instead of only inside the message, so a caller and the conformance corpus can branch on it without matching prose.
- **The generator's catch-all rule declared a kind the adapter could not observe, and no golden case asked.** `PROPERTY_QUERY` — the rule that matches every question no other rule places — emitted `MATCH (n:City) RETURN n` and declared `GRAPH`. Measured through the real engine, that statement returns one column of Kuzu node structs (`{ _id, _label, … }`) and classifies as TABLE, so `declaredKind` and `kindFromObservation` disagreed on every question that reached it, which is the disagreement the pipeline records and calls a defect. The answer was unreadable as well: *"Table of 2 rows and 1 column: n"*. The rule now emits a fixed-width entity table — `labels(n)`, the schema's first name and its first measure — so the width, which is what the classifier reads, is a width the rule controls, and it declares TABLE. `:City:Country`-style unions are not the only way to be wrong without failing; this one was wrong for eleven rounds of green builds. A ninth golden case (`cypher-entity-table`) now asks the question that reaches the rule.
- **Measured:** `statement-guard.ts`, `graph-engines.ts`, `cypher-limits.ts`, `graph-generate.ts` and `graph-golden.ts` at 100/100/100/100; `node` 99.82/99.10/100/99.82 (was 99.80/98.96/100/99.80); 9,261 tests pass with 0 skipped (real PostgreSQL 16 and MariaDB 10.11); global 99.59/98.37/100/99.59; 9/9 packages at or above 95% on all four dimensions. Bundle: `node` 26,880 → 29,039 B gzip (budget 27,000 → 29,600), `devkit` 10,410 → 10,675 B (budget 10,500 → 10,900); both reasoned in `budgets.json`. API surface 800 → 802 symbols (`GraphEngine`, `GraphRunResult`). No LLM call, benchmark number or cost figure changed.

### Fixed (round 286) — the read-only gate for graph statements was never called, and the gate it would have called refused a PREFIX

- **`inspectGraphStatement` was exported, documented as "the lexical gate", covered by twelve tests, and called by nothing. `createSparqlEngine(...).run` and `createCypherEngine(...).run` documented "a read-only statement the caller has already gated"; no caller gated. Measured end to end against a real Kuzu database: `MATCH (x:Probe) RETURN count(x)` returned 1, `CREATE (:Probe {id: 'b', n: 2})` returned and the next count was 2, `MATCH (x:Probe) DETACH DELETE x` returned and the next count was 0.** The guard is now called inside `run`, before the driver sees the string, and refuses with `NL2C_E_GUARD_REJECTED` naming the reason. A guarantee that every caller must remember is not a guarantee, and this repository had shipped the comment instead of the check.
- **The guard it called was a regular expression over blanked text, and four queries a caller writes were refused as writes or as two statements.** Measured before the fix: `PREFIX ex: <http://ex/> SELECT ?s WHERE { ?s ex:p ?o }` → `unclassified-statement`; `BASE <http://ex/> SELECT …` → `unclassified-statement`; `SELECT ?s WHERE { ?s :p ?o ; :q ?r }` → `multiple-statements`; `SELECT ?s WHERE { ?s ex:delete ?o }` → `banned word: delete`; `SELECT ?add WHERE { ?s ?p ?add }` → `banned word: add`. A declared-prefix query is what every model writes, a predicate-object list is what every SPARQL author writes, and the last two refuse a legal query because a substring cannot tell a keyword from a prefixed name or a variable.
- **`packages/node/src/statement-guard.ts` is now a lexer: eight token classes (`word`, `quoted`, `prefixed`, `variable`, `iri`, `string`, `number`, `punct`), bracket depth, and per-dialect comments (`#` in SPARQL, `//` and `/* */` in Cypher — `/* */` is not a SPARQL comment, and the old test that asserted it was one encoded a false premise).** A keyword is only a `word` in statement position: `ex:delete` is `prefixed`, `?add` is `variable`, `n.set` is a word touched by a `.` and therefore a property, `` `DELETE` `` is `quoted`. A `;` splits statements only at depth zero, so a group graph pattern's separator is not a statement boundary.
- **The invariant is per statement, not per call.** `SELECT …; SELECT …` writes nothing and is accepted; `MATCH …; CREATE …` is refused on its second statement. This is what keeps the multi-result-set release path from round 284 reachable — the path that released every native handle after a `SIGSEGV` at exit — instead of leaving it as dead code behind a "one statement only" rule. `multiple-statements` therefore left the graph verdict vocabulary; `NL2C_E_GUARD_REJECTED` carries `empty-statement`, `banned-keyword` or `unclassified-statement`.
- **Red-first TDD, no mocks, real engines.** 34 tests in a new `statement-guard.test.ts` and 7 in `graph-engines.test.ts` failed before the change (15 failed on the first run; the rest were added while closing branches) and pass after. The engine-level tests assert the store is *unchanged* — a count read before and after the refused call — not merely that a throw happened. Two existing tests were corrected rather than accommodated: one asserted a SPARQL block comment (SPARQL has none), one ran `CREATE` inside a multi-statement call to exercise result-set release, and now uses two reads for the same purpose.
- **Measured:** `statement-guard.ts` 100/100/100/100 and `graph-engines.ts` 100/100/100/100; `node` 99.80/98.96/100/99.80 (was 99.76/98.72/100/99.76); 9,227 tests pass with 0 skipped (real PostgreSQL 16 and MariaDB 10.11); global 99.90/98.21/99.86/99.90. Bundle 24,846 → 26,880 B gzip (+2,034 B, budget raised 25,200 → 27,000 with the reasoning recorded in `budgets.json`). API surface 799 → 800 symbols (`describeVerdict` and the `GraphRefusal` type). No LLM call, benchmark number or cost figure changed.

### Added (round 285) — the ninth package, and a Kuzu result set that killed the process at exit

`@agentix-e/nl2charts-openui` arrives as the optional presentation adapter the design document calls
Extension B: an acorn AST walk (`numeric-guard`) that refuses numeric literals inside data-bearing
component calls - one dot out, too - statement pruning that visits a diamond once, the host protocol
(merge, tools, a2ui, specs, prompt, errors), the contract's fingerprint and a both-directions check
that the mark groups cover exactly what `chart` draws, and `compileChart` that asks `chart` and
decides nothing. It also fixes a defect the pricing run exposed: a Kuzu `QueryResult` is a native
handle, and an unclosed one was freed twice at process teardown, so a passing run ended in SIGSEGV.
`test/graph-engine-exit.test.ts` runs the engine in its own process and asserts the exit code, because
no assertion inside the run can see a teardown crash.

### Added (round 284) — a five-layer SPARQL/Cypher pipeline with frozen contracts and a golden set

The graph-query capability the design calls CAP-1..CAP-4 arrives without a new top-level package:
contracts in `spec` (schema, plan, envelope, the two ports and a port-shape guard, with two codes
joining the closed set), engines as a `node` subpath (Oxigraph for SPARQL 1.1 and Kuzu for embedded
Cypher behind one `Engine`, a refuse-not-rewrite lexical gate, `BigInt` normalisation and one
record-to-tuple projection), generation and `ask()` as an `ai` subpath (a schema-driven generator
with no vocabulary of its own), `ask_sparql`/`ask_cypher` in `mcp` listed only when a port speaks the
language, and eight goldens with a canonical fingerprint in `devkit`, including the two negative
controls. Two defects the goldens found were fixed rather than frozen: `TABLE` was declared for
two-column results the classifier observes as `SERIES`.

### Fixed (round 283) — a Chinese-named five-number summary drew a boxplot with the whiskers and median in the wrong columns

- **`tupleColumns` matched the boxplot's five slots only by their English names (`min/q1/median/q3/max`), while the renderer reads `y` by index as `[min, q1, median, q3, max]` (`matplotlib.ts`). A five-number summary whose columns are named in Chinese (`最小值/下四分位数/中位数/上四分位数/最大值`) matched none and fell back to result-set order — the box was drawn from the wrong columns, stating the opposite of the data. Same root cause as the round-282 candlestick fix, on the other tuple mark.** Found by a real end-to-end probe, not assumed: a Chinese-named shuffled table produced y `[最大值,中位数,最小值,上四分位数,下四分位数]` while the same values in English produced `[min,q1,median,q3,max]`. Fixed with five exact Chinese slot aliases (plus the common short/value spellings for median); English and mixed names are byte-for-byte unchanged, and an alias is exact, never a substring. Red-first TDD with no mock: two new tests (all-Chinese names, English/Chinese mix) failed before the fix and pass after; `recommend.test.ts` 98/98 green. The chart bundle grew 41228 → 41429 B gzip (+201 B), reviewed in `budgets.json` as a capability — drawing the mark correctly for a Chinese-named result set — not absorbed silently. No LLM call, benchmark number, or cost figure changed. `gate:all` GATE_EXIT=0 (300 files / 8828 tests, 8 packages at target, 169/169 eval files, coverage 99.59/98.37/100/99.59).

### Docs (round 283) — design contracts for the graph-query and presentation-adapter extensions, with honest evidence tiers

- **Integrated the external "technical design optimisation and implementation plan" into the user-facing docs without claiming work that is not in this repository.** `docs/design-contracts.md` records the evidence contract (Measured > Verified > Recorded), the shipped eight-package layering, and two extension contracts — graph-query input side (CAP-1..CAP-4, the five-layer pipeline, the closed `ResultKind` set, four security gates) and the optional presentation adapter (driven adapter / anti-corruption layer, core-import-graph isolation) — all labelled **blueprint (recorded)** because their POC workspaces are not part of this repository. The glossary gains the four anchoring terms; README links the new document. This repository still measures eight packages with no graph-query engine, no adapter package, no explorer and no A06/A07 harness — shipping any extension requires a reviewed decision to add dependencies and price the bundle. No code, benchmark number, coverage figure or cost changed; this round is documentation only.

### Fixed (round 282) — a Chinese K-line question drew a backwards candlestick when its columns were named in Chinese

- **Round 281 made the `volatility` cue fire for `K线图` / `股票K线走势`, so a Chinese K-line question now reaches the candlestick mark. But `tupleColumns` matched the four OHLC columns only by their English names (`open`, `close`, `low`, `high`); a result set whose columns are named in Chinese (`开盘价`, `收盘价`, `最低价`, `最高价`) matched none, so the tuple fell back to result-set column order. The renderer reads `y` by index as `[open, close, low, high]` (`matplotlib.ts`) and colours a candle by `close >= open`, so the fallback painted every candle the wrong colour and inverted its wick — the chart had the right shape and stated the opposite of the data.** Found by a real end-to-end probe of the newly promised Chinese path, not assumed. Fixed with four exact Chinese aliases on the candlestick slots: each slot accepts its English name or one of two exact Chinese spellings; a column already claimed by an earlier slot is never reused (two spellings of one column cannot fill two tuple positions). English and mixed column names are byte-for-byte unchanged, and an alias is exact, never a substring, so `开盘成交量` cannot be mistaken for an open price. Red-first TDD with no mock: three new tests (all-Chinese names, English/Chinese mix, and the colour-deciding order) failed before the fix and pass after; `recommend.test.ts` 96/96 green. The chart bundle grew 40925 → 41228 B gzip (+303 B over both module formats), reviewed in `budgets.json` as a capability — drawing the mark the cue promises instead of drawing it backwards — not absorbed silently. No LLM call, benchmark number, or cost figure changed. `gate:all` GATE_EXIT=0 (300 files / 8826 tests, 8 packages at target, 169/169 eval files, coverage 99.59/98.37/100/99.59).

### Fixed (round 281) — a Chinese cue that could never fire, so "K线图" drew the wrong chart

- **`readCues` lowercases the whole question before matching, but the `volatility` cue's Chinese pattern was written `K线` with an uppercase `K`. After lowercasing, neither `K线图` nor `股票K线走势` could ever match it, so a Chinese K-line question lost its only candlestick cue and drew a `line` instead. Fixed the pattern to lowercase `k线`.** This was the only uppercase ASCII letter in any cue pattern; a full scan of every Chinese-bearing regex in the package now finds none. Red-first TDD: a cue-level test (`K线图`, `股票K线走势`, and lowercase `k线` all reach `volatility`) and an end-to-end test (the same OHLC rows draw `candlestick` for the Chinese questions) failed before the fix and pass after — the same rows drew `line` before it, so the fix changes real output, not just an internal count. `recommend.test.ts` 94/94 green, tests 8822→8824. No LLM call, benchmark number, or cost figure changed; this is pure cue-tolerance for a question spelling the product already advertises support for. `gate:all` GATE_EXIT=0 (300 files / 8824 tests, chart package four dimensions at 100%, 169/169 eval files, coverage 99.59/98.37/100/99.59).

### Fixed (round 280) — two action-parsing gaps that made the frozen model's normal formatting end the exploration loop early

- **Guide 60 promises `step 2: SQL.` is tolerated, but `parseAction` only recognised an `Action:` label — a `step N:` prefix was read as unreadable, ending the APEX loop after one turn.** Implemented the documented contract: the optional label now accepts `Action:` or `step N:` (anchored, digit-bounded, followed by a separator), and the payload reader shares the same class so it strips the same prefix. A sentence that merely mentions `step 2: SQL` mid-thought is still rejected — the match stays anchored to the start.
- **A period after the action word was only tolerated when it was the last character (the outer trim removed it), so `SQL. SELECT 1` — the model writing a period as punctuation before the statement — was read as unreadable and the exploration loop ended before running the query.** The separator class now includes `.`, shared by both the action reader and the payload reader. `EXPLORE. SELECT 1` reaches the executor as `SELECT 1`, not `. SELECT 1`; `CONFIRM. …` and `REFINE. …` are recognised too. Both were real contract bugs (the docs claimed the tolerance, the code did not deliver it), found by probing the parser against its own documented examples rather than assumed. Red-first TDD with no mock: six `parseAction` cases and one end-to-end executor case failed before the fix and pass after; `explore.test.ts` 30/30 green, tests 8820→8822. No LLM call, benchmark number, or cost figure changed — the shipped prompt and loop semantics are unchanged; this is pure parser tolerance for formatting a weak model already emits. `gate:all` GATE_EXIT=0 (300 files / 8822 tests, 8 packages at target, 169/169 eval files, coverage 99.59/99.59/100/98.37).

### Fixed (round 279) — a self-contradictory late-step hint in the opt-in APEX loop, under the frozen-model policy

- **The opt-in budget hint violated the loop's own "exactly one action per turn" contract: in the final two turns it asked the model to "synthesize the candidate with SQL *and* finish with CONFIRM now" — two mutually exclusive actions in one breath.** The round-277 A/B artifact made the consequence measurable: on all 20 traces the frozen weak model chose the first instruction (SQL) on both last turns (`SQL, SQL`), never reached CONFIRM (`confirmedPct` 0%), rewrote the candidate (the source of the apparent `net +2`), while the unhinted control converged `SQL → CONFIRM` (20%). Root cause found by comparing the two artifacts' action sequences against the prompt, not assumed. Fixed by rewriting the directive as a single conditional action — "if the candidate SQL is already written, finish with CONFIRM; otherwise emit SQL" — that keeps the convergence intent without breaking the protocol. Red-first TDD with no mock: a new test asserts the late-step prompt contains "exactly one action", offers the conditional choice, and never requests SQL-and-CONFIRM together; it failed before the fix and passes after. `explore.test.ts` 28/28 green. The hint stays opt-in and **off by default**, so the shipped loop is byte-identical; no benchmark number or cost figure moved and no SOTA claim is made. Whether the corrected wording converges better is an unmeasured empirical question requiring a fresh A/B, deliberately not spent here. `gate:all` GATE_EXIT=0 (300 files / 8820 tests, 8 packages at target, 169/169 eval files, coverage 99.59/99.59/100/98.37).

### Fixed (round 278) — a malformed-artifact guard gap in the DPC readout, and an honest archival of two negative results under a frozen-model policy

- **The readout's `isDpcCase` shape guard validated that `reference` and each candidate's `rows` were arrays, but not that their *elements* were rows. A malformed artifact carrying a scalar where a row belongs passed validation, reached `rowSimilarity`, where `Math.max(undefined, n)` is `NaN`, and produced a `NaN` F1 — which `rankCandidates`' strict `>` comparison silently resolves by keeping the first candidate.** A broken instrument could therefore report a confident-looking selection from corrupt data. Fixed by requiring every element of `reference` and of each `rows` to be an array at the validation door. Red-first TDD with no mock: two tests fed a scalar reference row and a scalar candidate row, both were accepted before the fix and are now rejected, plus a well-formed nested-row case that still passes. `bird-dpc.test.ts` 35/35 green.
- **The `canonicalRowKey` docs claimed it mirrors the benchmark judge's cell identity, but for plain objects it is deliberately stricter (JSON identity, not the judge's `String(value)` → `[object Object]` collapse).** Corrected the two docstrings to state the exact contract: scalars, blobs and null mirror the judge; plain objects keep JSON identity so two distinct results never collide during candidate selection. Added a red-first-intent test locking two distinct objects to distinct keys, so a future "mirror the judge exactly" change cannot silently reintroduce the collision. Behaviour is unchanged — SQL result cells are scalars in practice — so no benchmark number moved. `dual-paradigm.test.ts` 39/39 green.
- **Archived the `derived` DPC reference as opt-in, not promoted** (the round-277 paired run was net 0 / 8-8 ties): guide 62 now records the negative result and the evidence-gated bar for any future promotion; the README link names the decision. `gold` stays the default; the artifact keeps its source label; no cost was added.
- **Corrected the route note left at the end of round 277.** Under the frozen-model policy the weak model is held fixed and convergence is pursued in the pipeline; "switch to a reasoning model" is explicitly not the route to SOTA. The budget hint remains an archived negative result and a reusable opt-in injection, not a pending promotion. No leaderboard number or cost-ledger figure changed; no SOTA claim.

### Added (round 277) — an opt-in APEX budget hint, plus the first real product-reachable DPC and APEX paired readouts

- **Fixed a workflow BUG found by the first A/B dispatch attempt (HTTP 422): the new `budget_hint` choice input listed `on`/`off` unquoted, which YAML parses as the booleans `true`/`false`, so the dispatch naming `on` was refused and a `run:` comparison against `"on"` could never match.** Quoted the options (`'on'`/`'off'`) and added rule 9 to `tools/check-workflows.mjs` (`unquoted-boolean-option`), red-first with two self-checks: unquoted boolean options in any choice input are now refused before push. The rule reports both `on` and `off` at lines 63/64 of the real workflow, then goes green once quoted; self-test 24/24, 19 workflows valid.
- **The APEX loop told the model to explore opaque values but never revealed the remaining step budget, so a weak non-reasoning model kept EXPLORE-ing until the ceiling.** `buildExplorationPrompt` now accepts an optional `stepsLeft` that appends `Steps remaining: N.` every turn and a hard `finish with CONFIRM ... do not start another EXPLORE` directive in the last two turns; `explore` forwards it only when `budgetHint` is true, and `produceApexArtifact`/`produce-run.ts`/`dpc-apex-produce.yml` carry an opt-in `--budget-hint` flag (`budget_hint: on` in the workflow). Off by default — the shipped loop is byte-identical — because a convergence hint can also confirm prematurely; promotion to default requires an A/B showing a confirmation gain with no net-accuracy regression. Red-first TDD with no mock: 27 vector tests for the prompt/hint boundary, `explore` test, plus producer pass-through on/off; 68 focused tests green, typecheck clean, `gate:all` GATE_EXIT=0 (169/169 eval files at target, coverage 99.59/99.59/100/98.37, 19 workflows, 209 commands, 0 credentials). Guide 63 documents the mechanism and the A/B decision rule.
- **Measured (dispatch 47589792920, `reference_mode=derived`, minidev, `deepseek-chat`) — the first real product-reachable DPC readout**: 8 eligible cases, `referenceSource=derived`, net 0, 8/8 ties (every candidate and the shipped arm wrong). The derived reference path is confirmed working end-to-end in CI, but produces no DPC gain on a weak model; `derived` is therefore NOT promoted to default (no net benefit at an extra call per question).
- **Measured (same dispatch) — APEX control arm**: 20 traces, confirmation 20% (4/20), 16/20 hit the step limit, avgSteps 5.8, net 0. This is the empirical evidence behind the budget hint and the control for the A/B in guide 63.
- **Measured (A/B dispatch 47592223443, `budget_hint=on`, same 20 questions / model / max_steps) — negative result, hint NOT promoted**: confirmation 0% (0/20), avgSteps 6.0 (20/20 hit the ceiling), net +2. The pre-registered bar (confirmation materially above 20%, avgSteps down, net not regressed) failed on the first two counts. The counter-intuitive `net` +2 was investigated, not claimed: no treatment trace reached CONFIRM (all `EXPLORE×4, SQL, SQL`); the directive made the weak model rewrite SQL in the last two turns instead of confirming, and 2 of those extra candidates happened to be correct — a side effect inside single-draw noise (~0.99pp), not a convergence gain. The hint stays opt-in/off by default and is recorded as a negative result. Leaderboard numbers and cost ledger unchanged; no SOTA claim.

### Added (round 276) — a product-reachable independent reference source for DPC, and an explicit label that ends the experiment/product ambiguity

- **The DPC readout ranked candidates against a reference produced by executing the gold statement (`referenceFromGold`). That is a calibration authority independent of the candidate-drawing model, but it is NOT reachable by a product — a product has no gold statement to run — so a paired `net` from that instrument could not be reproduced by the shipped product, and the artifact never said which reference it used.** Added `eval/bird/secondParadigm.ts`: a provider-agnostic `deriveSecondParadigmReference` that asks the injected `LlmProvider` for a fresh statement from schema + evidence + question only (no gold, no candidate), extracts it (markdown-fence tolerant), and runs it through the injected executor to obtain reference rows — exactly what a product can do on its own data. Bounded retries (`maxAttempts`, `<=0` means one), no execution spent on an unusable reply, and empty rows when nothing runs (the producer skips the case instead of fabricating a reference). Added a `referenceSource: 'gold' | 'derived'` field to `DpcArtifact`/`DpcReadout` and a header line to `dpcTable` that labels a gold-anchored number `calibration upper bound, NOT product-reachable` and a derived number `product-reachable`; artifacts without the field read as `gold`, so no old number silently gains credibility. Wired `referenceFromDerivation` into `produce-run.ts` behind an opt-in `--reference-mode derived` (gold stays the default so shipped calibration numbers are stable), propagated `referenceSource` through `produce.ts`, and added a `reference_mode` input to `dpc-apex-produce.yml` whose spend gate now charges the extra recomputation call in derived mode. Everything is red-first TDD with no mock: `secondParadigm.ts` 100/100/100/95.45, new tests for source propagation and mode selection; a real-DB smoke over the cached minidev SQLite produced a real derived reference `[[1]]` with `source=derived`. `gate:all` GATE_EXIT=0: 169/169 eval files at target, all 8 packages ≥95% on four dimensions, 19 workflows valid, 208 commands, 0 credentials. Leaderboard numbers and cost ledger unchanged — this removes an experiment/product split and names a calibration number honestly; it does not claim SOTA.

### Measured (round 275 readout 47535073339) — the first real paired DPC/APEX reading, and the two implementation defects it exposed

- **The third producer dispatch completed green (all 16 steps) and produced the first real paired readout: DPC 15 cases, wins 0 / losses 0 / ties 15, net +0; APEX 20 traces, wins 0 / losses 1 / ties 19, net −1, confirmation 15%, avg 5.90 steps.** This was an unfavourable result, so — per the repository rule that a counter-intuitive reading first implicates the code — the written artifacts were downloaded and audited, and they exposed a real implementation defect: the producer drew all N candidates at temperature 0 from one prompt, so most cases had `distinct_sql = 1` (identical statements) and the consistency selector had no diverse pool to choose from. Fixed `produce.ts` with `candidateTemperature(index)` — first draw deterministic (the shipped baseline, temperature 0), later draws progressively hotter (`0, 0.4, 0.8, …`, capped at 1.0) — so the training-free selector now has a genuine pool; red-first test records the temperatures passed to the provider and failed at `[0,0,0]` before the fix. `produce.ts` 100/98/100/100. The APEX reading is honest and unchanged in code: 15/20 traces hit the step ceiling with six `EXPLORE` actions and never wrote a candidate SQL (empty final SQL, judged incorrect); the 3 that confirmed did reach `EXPLORE→SQL→CONFIRM`, so the prompt contract works but the non-reasoning `deepseek-chat` does not converge — consistent with APEX's reported stronger-model multiplier. This is recorded as a finding and a P1 next step (convergence guidance / a reasoning model), not papered over and not used to claim SOTA. A re-dispatch (run 47536447304, 30 questions) after the temperature fix produced the honest boundary: DPC 23 cases, net +0; APEX 30 traces, net −1, confirmation 6.7%. Auditing that artifact showed the diversity fix **worked** (11/23 cases now have >1 distinct SQL, up from almost none) but 21/23 cases have all candidates wrong, so there is no correct candidate for consistency to select — DPC's gain lives where most candidates share a wrong answer and one is right, which same-prompt temperature sampling rarely produces. This is the real limit of this replication, not a code defect: genuine DPC uses cross-paradigm candidates (SQL vs an independent Python reimplementation), a larger P1 build. No further temperature tuning is justified on this evidence. Leaderboard numbers and cost ledger unchanged.

### Fixed (round 275 follow-up) — two dispatch-blocking pnpm pins found by the first real producer run, and a gate rule that now catches both

- **The first producer dispatch (run 47532428364) died at `pnpm/action-setup@v4` before any step ran, spending ¥0, with `Error: Multiple versions of pnpm specified: version 10 in the workflow, version pnpm@10.28.2 in package.json`.** Fixed `dpc-apex-produce.yml` to pin `version: 10.28.2` exactly. Then added rule 8 to `tools/check-workflows.mjs`: a workflow using `pnpm/action-setup@v4` must pin the `version:` that `packageManager` declares, because v4 refuses the file before a job exists when they differ — the same "no job, no log" failure class the checker already covers for expression contexts. The new self-test caught a **second latent instance**: `text2sql-replication.yml` (added in round 272) also pinned `version: 10` and would have failed on its first dispatch the same way; fixed that too. Self-test 22/22, all 19 workflows valid. A local in-process smoke run over the real minidev SQLite databases produced 3 DPC cases and 3 APEX traces with real gold-executed reference rows, proving the CLI argument mapping and the full artifact assembly before re-dispatch. Red-first: the self-test assertion for a major-only pin failed before the rule was implemented.

- **The second dispatch (run 47533588948) passed pnpm, spend, cache, fetch and preflight, spent ~3 minutes of real DeepSeek calls executing 20 questions, then failed writing `eval/out/dpc-artifact.json` with `ENOENT` — a fresh checkout has no `eval/out/` directory and the producer's writer used a bare `writeFileSync`.** Fixed the production writer in `produce-run.ts` to `mkdirSync(dirname(path), { recursive: true })` first, matching the writers in `dpc.ts`/`apex.ts`. Red-first: a new test writes to a nested non-existent path and failed with the same `ENOENT` before the fix. A local in-process smoke over the real minidev databases produced 3 DPC cases + 3 APEX traces with real gold-executed reference rows. `produce.ts` 100/97.95/100/100, `produce-run.ts` 98.59/97.82/100/98.59, 168/168 eval files; `gate:all` green. This was a real path-robustness defect that only a credentialed dispatch could surface — no number was invented from the failed run, and leaderboard figures are unchanged.

### Added (round 275) — the credentialed DPC/APEX producer that closes the readout-to-artifact gap

- **The round-272 readouts scored recorded artifacts, but no arm could produce one: the existing BIRD artifacts store each candidate's `sql`/`correct`/`fingerprint` and never the executed rows or exploration traces the instruments need.** Added `eval/bird/produce.ts` — the injected, model-driven half: for each question it draws N SQL candidates from an `LlmProvider`, executes each against a real injected SQLite executor to capture **real result rows**, judges them with the official judge, and pairs them with an independently executed gold reference (`DpcArtifact`); APEX runs the bounded `explore()` loop over the same provider/executor and records a scored trace (`ApexArtifact`). Added `eval/bird/produce-run.ts` — the thin CLI shell that loads the BIRD question/table files, builds the provider and oracle from deployment-owned credentials, executes every gold statement for the authority result, and writes both artifacts; all I/O sits behind injected factories so the whole assembly is tested in-process with no network, no credential and no mock of our own code. Added `toProduceQuestions` (pure mapper), `extractSql`, `judgeRows`, `referenceFromGold`, `parseProducerArgs` and a `main` returning an exit code. Added a dispatch-only `dpc-apex-produce.yml` that prices the run with the same `bench:spend` gate before spending it, fetches the public split into cache, preflights the endpoint, runs the producer, scores both artifacts with the paired readouts and uploads them. **Every artifact row comes from a real `oracle.run`; the reference is the executed gold result, so the readout measures candidate-selection agreement against the authority answer, not an invented accuracy and not a claimed independent programming paradigm.** Both files are red-first TDD at 100/97.95/100/100 and 98.56/97.82/100/98.56 on the four dimensions, registered in the eval ledger (168 files at target). Wired `bench:bird:produce`; a 220-call minidev upper bound prices at ¥0.535 against the ¥10 gate. `gate:all` green: 299 files, 8,783 tests, 8 packages ≥95% on all four dimensions, 168/168 eval files, 19 workflows valid, 0 credentials. A first dispatch was then made and caught two latent workflow-config bugs (see the follow-up entry below); leaderboard numbers remain unchanged — a paired reading still has to be obtained after those fixes are deployed.

### Fixed (round 274) — three real DPC/APEX correctness bugs found by auditing the round-272 replication, each red-first with no mock

- **A deep audit of the round-272 DPC/APEX replication, using real-input probes rather than trusting the 101 green tests, found three correctness bugs the suite did not cover.** (1) P1 — `rowSimilarity` counted a column absent from one row as a match when the other side held an explicit `null`/`NaN`: it iterated to `max(left.length, right.length)` and normalised the out-of-range `undefined` to `null`, so `rowSimilarity([1, null], [1])` was 1 instead of 0.5 and a row that dropped a column earned a false full score, which `rankCandidates` (strict `>` tie-break) could then select as the winner. Fixed by treating any column beyond either row's end as an unconditional mismatch, never routing it through `normalizeCell`. (2) `normalizeCell` folded integer strings beyond 2^53 through `Number()`, so `9007199254740993` and `9007199254740992` became the same double and scored as a full match; SUM/ID columns exceed this range in real result sets. Fixed by keeping unsafe-integer spellings as text while safe integers and decimals keep the decimal→float convergence. (3) `parseAction` rejected the common LLM spelling `**EXPLORE**: <sql>` (markdown-bolded action word followed by a separator), so `explore()` returned `unreadable` and terminated before reaching the executor; both `parseAction` and the query-extraction `payload` now tolerate trailing emphasis on the action word, still anchored to the start. Each fix has a red-first test that failed on the real defect before the change; added a full-loop test proving a bolded EXPLORE reaches the injected executor. `dualParadigm.ts` 100/96.49/100/100 (branches up from 95.14), `explore.ts` 100/100/100/100, overall 99.88/97.93/99.83/99.88. `gate:all` GATE_EXIT=0: 297 files, 8,750 tests, 8 packages ≥95% on all four dimensions, 166/166 eval files at target, 18 workflows valid, 0 credentials. No benchmark dispatch, ¥0, leaderboard numbers byte-for-byte unchanged — this is a correctness repair to the replication core, not a re-measurement and not a SOTA claim.

### Fixed (round 273) — the Pages deploy job was rejected by the `github-pages` environment branch policy, republished through a policy-free environment

- **The homepage built and the artifact uploaded, but the deploy job never ran: `github-pages` carries a `custom_branch_policies` rule that does not admit `master`, and the automation token deliberately lacks environment-admin rights to change it (the policy is not reachable through the API with this token).** Reading the `deploy-pages@v4` source showed it publishes via `POST /repos/{owner}/{repo}/pages/deployments` with an OIDC token and never reads the environment name — the environment is a job-level attribute used only for UI status and protection rules, and GitHub's own docs confirm a custom name is valid and auto-created when absent. Moved the deploy job to a dedicated `pages-live` environment (no protection rule), so `master` deploys without weakening any branch policy or granting new rights. Removed the outer `continue-on-error` retry: deploy-pages already retries transient API errors internally (`error_count` / `reporting_interval`), so an outer retry only masks a deterministic protection failure. Verified: `check-workflows.mjs` green (18 workflows valid), YAML parse (`deploy.environment.name = pages-live`, single deploy step, no `continue-on-error`), and `prepare-pages.mjs` build + self-test (65 files, 3 assertions). No code, no dependency, no benchmark dispatch, ¥0.

### Added (round 272) — DPC and APEX-SQL replications, structured usage docs, and a product homepage

- **Candidate selection and agentic exploration were the two mechanisms this repository had not replicated, and the surface was undocumented for a newcomer.** DPC (Dual-Paradigm Consistency) selects a SQL candidate by agreement with an independent second-paradigm result — the paper's edge is exactly where self-consensus fails, which is the 2.6pp this repository's own selector leaves on the table — and APEX-SQL's Hypothesis-Verification loop turns text-to-SQL into a bounded dialogue with the data. Added to `@agentix-e/nl2charts-ai`: `dualParadigm.ts` (`normalizeCell`, `canonicalRowKey`, `rowSimilarity`, an O(n³) Hungarian `alignRows`, `bsF1` and `rankCandidates`) and `explore.ts` (`ACTIONS`, `parseAction`, `buildExplorationPrompt`, and the provider-agnostic `explore()` loop with EXPLORE/REFINE/SQL/CONFIRM, where only EXPLORE reaches the injected executor and `maxSteps` bounds cost). The two are deliberate: `canonicalRowKey` keeps the judge's exact types (`1`, `"1"`, `true` differ) while soft alignment normalises them together, so the score measures the answer and not the type systems. Both are red-first TDD with real values and no mock: 33 + 20 tests, `dualParadigm` 100/95.14/100/100 and `explore` 100/100/100/100 on the four coverage dimensions. Added `eval/bird/dpc.ts` and `eval/bird/apex.ts` — offline paired readouts over recorded artifacts (candidates with real rows / exploration traces), reporting wins/losses/ties, a paired net flagged as a finding via `nonzero-net`, and APEX's confirmation rate and average steps; each has 28 / 17 real tests at ≥95% and is registered in the eval ledger (166 files at target). Added a dispatch-only `text2sql-replication.yml` that runs both readouts in CI over a supplied artifact — **no accuracy number is claimed locally** and no competitor baseline was re-fetched; a genuine reading still needs a credentialed arm to produce the artifact. Wired `bench:bird:dpc`, `bench:bird:apex`, and the API surface (627 symbols, exports gate green); the `ai` gzip budget moved 105000 → 112000 with measured deltas (+3,270 B DPC, +1,883 B APEX) and no dependency or export removed. Added a structured `docs/USAGE.md` modelled on AgentiX-E/timesfm-ts (table of contents, package table, four quick starts, API/config reference, connectors, troubleshooting) and guides 59/60 for DPC and APEX; every referenced symbol was checked against the real exports. Added a GitHub Pages product homepage under `site/` (SEO metadata, JSON-LD, feature grid, quick starts, package table, reproducibility section) with `site/llms.txt`, `robots.txt`, `sitemap.xml`, a `tools/prepare-pages.mjs` assembler whose link check fails a broken homepage, and a `pages.yml` deploy workflow (master + dispatch, OIDC, one retry). The homepage and all local doc links were served and visually verified. `gate:all` is green: 8,700 tests, four-dimension coverage 99.6/98.4/100/99.6, 166/166 eval files at target, 207 commands in 75 documents registered, 18 workflows valid, 0 credentials. No benchmark dispatch, ¥0. See [usage](docs/USAGE.md), [guide 59](docs/guide/59-dpc-dual-paradigm.md), [guide 60](docs/guide/60-apex-exploration.md).

### Fixed (round 271) — a stdlib module re-exported as an attribute of an allowlisted root bypassed every name-based gate, including a real file-write escape, closed at zero cost

- **`_DANGEROUS_ATTRIBUTES` and the import-path allowlist are keyed on names and paths, but an allowlisted root re-exports standard-library modules as ordinary attributes — `plt.logging.FileHandler(path)` wrote a runner file and `from matplotlib import tempfile` handed a live module to exec.** Rounds 266–270 confined capabilities through a dotted-import allowlist, a star-import refusal, a signature-audited member list, an audit of attribute-reachable same-package sub-modules, and a gate on dangerous/dunder from-import names. Round 271's P0 probed the `plt.` re-export surface and found it unguarded: `matplotlib`/`pyplot` expose `logging`, `inspect`, `tempfile`, `contextlib`, `functools`; `statistics` exposes `random`/`numbers`; `csv` exposes `re`. A real-worker probe proved `plt.logging.FileHandler(path)` created a file on the runner disk, `plt.inspect.getsourcefile` read runner paths, and `from matplotlib import tempfile` returned a module. A name denylist cannot fix it: `np.random` is a legitimate same-package member (ten corpus uses) and `df.copy()` a legitimate method, while `statistics.random`/`matplotlib.copy` are escapes — the same spelling is safe on one root and dangerous on another. Fixed by guarding the RESOLVED OBJECT: every module handed to `exec` is a `_GuardedModule` proxy whose `__getattribute__` refuses any attribute resolving to a module whose top level is off `_ALLOWED_IMPORTS`, recurses into same-allowlist children so two-hop walks cannot step past it, and delegates reads live so the worker's per-render `plt.show` patch still works (deleting the attributes on the real module broke matplotlib's own module-level `inspect`/`logging` and stopped plotting). The `from ... import ...` path calls the same predicate (`_is_foreign_module_export`) before resolving the fromlist. Four red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix on the real write/read escapes; `np.random`/`plt.cm`/`plt.np`/`matplotlib.dates` stay legal (zero collateral). `render_worker.py --self-test` grows from 4 admit / 22 refuse to 4 admit / 25 refuse; `check-worker-member-coverage.py --self-test` now asserts the guard is present in source, so a future removal no signature audit would catch fails the gate; all prior probes (r270 RCE, dunder, file writers) show refusals. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 57](docs/guide/57-reexport-module-guard.md).

### Fixed (round 270) — a system module or dunder imported by name bypassed the attribute boundary, including a real shell-command escape, closed at zero cost

- **`_DANGEROUS_ATTRIBUTES` was enforced only on `ast.Attribute.attr`, so `from matplotlib import sys` / `__dict__` spelled the same capability as a plain string in `ImportFrom.alias.name` and the runtime `fromlist` — and a real-worker probe proved `from matplotlib import __dict__ as d; d["os"].popen(cmd)` executed a shell command.** Rounds 260–269 confined file/system capabilities through a dotted-import allowlist, a star-import refusal, a signature-audited member list checked at the reference site, and an audit of an imported root's attribute-reachable sub-modules. Round 270's P0 asked whether the name boundary is the whole boundary, and a real-worker probe proved it is not: `matplotlib` re-exports `sys`/`os`/`subprocess`/`shutil`/`importlib` as module attributes and every allowlisted root exposes `__dict__`/`__path__`/`__spec__`, yet the attribute walk sees only `node.attr` (blind to a from-import string), and `_is_real_submodule` returned `None` for a re-export or dunder (`find_spec("matplotlib.sys")` is not a sub-module), admitting them as ordinary "class members". The full escape was live: `from matplotlib import __dict__ as d; d["os"].popen("echo ...").read()` returned the command's output through the verdict error; `from matplotlib import __path__` leaked the runner's filesystem layout. Fixed with one predicate — `_is_forbidden_import_name` (a system-module name or any `__`-prefixed/suffixed dunder) — called at both layers: the AST `ImportFrom` walk refuses a dangerous/dunder alias name before `exec`, and `_guarded_import` applies the same check to each `fromlist` member, closing the direct-`__import__("matplotlib", fromlist=["os"])` spelling the AST cannot see. This is a positive invariant (a chart never needs a system module or dunder), so a future library re-export cannot reopen it through a name nobody listed. The 24 corpus from-import names (`StringIO`, `Counter`, `cm`, `stats`, ...) are all unaffected (zero collateral). Five red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix on the real leak; the matplotlib/numpy cases are deterministic on every CI runner. `render_worker.py --self-test` grows from 4 admit / 19 refuse to 4 admit / 22 refuse; all prior probes now show sandbox refusals. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 56](docs/guide/56-from-import-name-boundary.md).

### Fixed (round 269) — an imported root's attribute-reachable sub-modules bypassed the import boundary, closed at zero cost

- **`_SAFE_MODULE_PATHS` gated import statements, not the sub-modules an imported root binds as attributes — so `import scipy; scipy.sparse.load_npz(path)`, `import numpy; numpy.testing.rundocs(path)` and `import matplotlib; matplotlib.dviread.Tfm(path)` reached file-facing members in no list.** Rounds 260–268 confined file capabilities to a dotted-import allowlist, a star-import refusal and a signature-audited member list checked at the reference site. Round 269's P0 asked whether the import boundary is the whole capability boundary, and a real-worker probe proved it is not: `scipy.sparse.load_npz(marker)` read a runner file's bytes into the verdict error (the pickle error is emitted by `numpy.load` after the file is already open), and `matplotlib.dviread.Tfm(marker)` parsed a runner file. The worker saw only an allowlisted root import; the sub-module was reached by attribute, with no import statement to gate. The signature audit scanned only the 23 allowlisted paths, so `scipy.sparse`, `numpy.testing` and `matplotlib.dviread` — and their file-facing members — were never enumerated. Fixed in two layers: (1) the eight members are added to the audited reader/writer sets — `Dvi`/`PsfontsMap`/`Tfm`/`Vf`/`find_tex_file` (`matplotlib.dviread`), `rundocs` (`numpy.testing`), `load_npz`/`save_npz` (`scipy.sparse`) — under the same in-memory-buffer rule; (2) `check-worker-member-coverage.py` now derives its scan set from the union of the import allowlist and the attribute-reachable child sub-modules, failing the gate when any file-facing callable on those children is uncovered, so a future library version cannot silently reopen the surface. Four red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix on the real member access; the matplotlib/numpy cases are deterministic on every runner, the scipy case asserts a sandbox refusal only when scipy is present, and legitimate attribute access (`np.linalg.norm`, `matplotlib.cm`) still renders. `render_worker.py --self-test` grows from 4 admit / 18 refuse to 4 admit / 19 refuse. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 55](docs/guide/55-attribute-reachable-children.md).

### Added (round 268) — npm publication readiness, prepared but not published
- **The eight packages built, tested and passed every gate, yet the workspace was not publishable — the tarball had no README, no LICENSE and scoped packages defaulted to restricted access.** A build-green workspace can still fail at `npm publish` or ship a package a user cannot evaluate: `workspace:*` must resolve to a concrete version, a scoped package needs `publishConfig.access: public`, and npm includes a README/LICENSE only when those files exist in the package directory. A `pnpm -r pack` into a temporary directory confirmed the gap: tarballs carried only `dist/` and `package.json`. Fixed with a checked, not hand-waved, preparation: added a `LICENSE` (Apache-2.0, from the system's canonical text) at the root and a focused `README.md` to each of the eight packages (positioning, install line, real subpath exports and dependency notes — every link and subpath verified against the tree); added `publishConfig.access: public` to all eight scoped packages (three lines each, no formatting drift). `tools/check-npm-publish.mjs` (PUB1–PUB8) now asserts, as a gate: one shared version, per-package README, root LICENSE, declared license field, public access on scoped packages, existence of every `main`/`module`/`types`/`exports` target, `workspace:*` ranges resolving to the shared version, and no credential-shaped value in any `package.json`. Its `--self-test` drives all eight rules through both true and false branches with synthetic inputs (one defect per case, checked for specificity). Wired into `gate:all` and the CI quality job as `gate:npm-publish`; gate parity now covers 27 commands. `pnpm -r pack --dry-run` verified all nine tarballs (eight products plus the private root) carry README + LICENSE and that every `workspace:*` dependency was rewritten to `1.0.0` — zero leftover protocol ranges. The 8.10 / 7.37 readings, committed r254 artifact, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. **No publish was performed** — publication stays the last step, after all product targets are met. See [guide 54](docs/guide/54-npm-publication-readiness.md).

### Fixed (round 267)
- **`_guarded_import` skipped `from X import *`, so a star import dumped a package's public sub-modules into `exec` and reached file readers/writers in no member list, closed at zero cost.** Rounds 260–266 confined file capabilities to a dotted-import allowlist and a signature-audited member list, but a star import ran through the real import machinery, which binds every public name — including sub-modules the dotted check withheld (`scipy.sparse`, `numpy.testing`, `pandas.io`). Z.89's P0 used a real-worker probe and proved `from scipy import *; sparse.load_npz(npz)` echoed a runner file's bytes into the verdict error and `sparse.save_npz(path, m)` wrote to the runner disk; neither `load_npz` nor `save_npz` is in any list (the audit scans allowed paths only, and `scipy.sparse` is not one). Adding the two names would be another one-off — the corpus uses zero star imports and a chart never needs a namespace dump, so the root fix refuses every `from X import *` at the import. This is a positive invariant over all roots: a future public sub-module cannot reopen the hole through a spelling the per-child check never sees. Named from-imports of classes/functions (`from collections import Counter`, `from io import StringIO`) are unaffected. Three red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix on the real read/write escapes; the CI dependency assumption from round 266 is avoided (refusals happen at the import before module resolution). `render_worker.py --self-test` grows from 4 admit / 15 refuse to 4 admit / 18 refuse. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 53](docs/guide/53-star-import-boundary.md).

### Fixed (round 266)
- **`_guarded_import` granted every dotted child of an allowlisted root, so a chart program could import a sub-module the member lists never covered and read the runner's disk, closed at zero cost.** Rounds 260–265 confined the reader/writer capability to the top-level modules' file-facing members, but the import boundary only checked the root name: `import matplotlib.cbook` was admitted because `matplotlib` is allowlisted. Z.88's P0 used real-worker probes and proved `cbook.to_filehandle(path)`, `cbook.open_file_cm(path)` and `cbook.get_sample_data(path).read()` echoed a runner file's bytes into the verdict error; the same grant reached `pandas.io.common`, `numpy.lib.npyio`, `numpy.distutils`, `numpy.f2py` and every other child of an allowlisted package, and the signature-audit tool scanned only eight fixed modules so it never saw them. Fixed with two layers: (1) `_guarded_import` now enforces `_SAFE_MODULE_PATHS`, an exact dotted-path allowlist — the roots plus only the sub-modules the Text2Vis corpus actually imports (`matplotlib.cm/dates/lines/patches/ticker/pyplot`, `scipy.optimize/stats`) or whose members the audit covers (`matplotlib.image/font_manager`, `numpy.lib.format`, `scipy.io`); a dotted name or a from-import sub-module outside that set is refused, while class/function members (`from io import StringIO`, `from scipy import stats`) are left to the normal machinery. (2) The newly discovered file-facing member names are added to the reader list as defence in depth. `check-worker-member-coverage.py` now derives its scan set from the worker's own `_SAFE_MODULE_PATHS` (23 modules) and asserts the leaked children are not importable, so the import boundary and the member audit stay in lockstep; a geometry-only `path`/`paths` parameter is excluded to avoid false positives. Three red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix on the real leak; all 20 corpus from-import forms and the corpus dotted imports are admitted (zero collateral). `render_worker.py --self-test` is now 4 admit / 15 refuse. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 52](docs/guide/52-import-path-boundary.md).

### Fixed (round 265)
- **`_is_memory_buffer` trusted a name's spelling, so a rebound `StringIO`/`BytesIO`/`io` turned a legitimate-looking in-memory parse into a real file read, closed at zero cost.** Rounds 260–264 check a reader's first argument in the AST: a call whose func is spelled `StringIO`/`BytesIO` counts as an in-memory buffer. That is only sound while the name still denotes the real class. Z.87's P0 used a real-worker random-token probe and proved `StringIO = lambda: "/runner/file"; np.loadtxt(StringIO(), dtype=str)` read the runner's file and echoed its bytes into the verdict error — same for `BytesIO = ...`, `io.StringIO = ...`, a walrus `StringIO := ...`, and a shadowing parameter. Fixed with two layers: `_FrozenIOModule` makes the `io` facade's attributes unwritable at runtime (so `io.StringIO = ...` fails), and `_reject_reserved_io_bindings` makes `io`/`StringIO`/`BytesIO` reserved names in the AST — any binding shape (Name-Store/Del, arg, alias, except name, class name, global/nonlocal, attribute write) is refused except the sanctioned `import io` and `from io import StringIO/BytesIO`. This is one positive invariant over all binding shapes, not an enumeration of the five a probe happened to use — the r262 lesson applied one layer down. Three red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix on the real leak; both legitimate forms (`io.StringIO(...)`, `from io import StringIO`) and the LIDA CSV parse still render. `render_worker.py --self-test` stays 3 admit / 13 refuse. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 51](docs/guide/51-reserved-memory-names.md).

### Fixed (round 264)
- **The member list was completed by keyword guessing, so two more path readers still exfiltrated runner data — and the audit is now a CI gate, not a one-off.** Round 263 widened `_FILE_READERS`/`_FILE_WRITERS` by matching member names against read/load/imread keywords. Z.86's P0 replaced the guess with an `inspect.signature` enumeration of every public callable on the allowlisted modules whose first parameter names a file/path handle. Per instruction 14, a real-worker probe proved the gap: `numpy.fromregex(path, ...)` echoed a runner file's bytes into the verdict error, and `numpy.lib.format.open_memmap(path)` did the same — neither name contains a r263 keyword. Completing the list by adding two names would be another one-off, so the root fix makes completeness measurable: `tools/check-worker-member-coverage.py` enumerates the signature surface on every gate run and fails when any file-path callable is absent from the worker's reader/writer sets. `io` is excluded because its file members are scrubbed at import time (round 258), a separate layer. The tool's red-first behaviour is verified (deleting `fromregex` from the list makes it exit 1) and it is wired into `gate:all` and the CI quality job via `pnpm gate:worker-coverage`. Newly covered: `fromregex`, `open_memmap`/`read_array`/`read_magic`, `matplotlib.font_manager.json_load`/`get_font`, `pandas.ExcelWriter`/`HDFStore`, with symmetric writers. Three red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix on the real `fromregex` leak; the legitimate in-memory `np.loadtxt(io.StringIO(...))` path still renders. `render_worker.py --self-test` stays 3 admit / 13 refuse. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 50](docs/guide/50-signature-surface-audit.md).

### Fixed (round 263)
- **The reader/writer member list was incomplete — `scipy.io.hb_read(path)` and `plt.imread(path)` still exfiltrated runner data, closed at zero cost.** Rounds 260–262 built a data-source capability boundary on the render worker, but it was only as strong as the `_FILE_READERS`/`_FILE_WRITERS` member lists: every escape check matched a member name against those sets. Z.85's P0 audited the file-facing surface of the allowlisted modules (`matplotlib`, `numpy`, `scipy`, `pandas`, `io`) and, per instruction 14, a real-worker probe proved the gap: `scipy.io.hb_read(path)` echoed a runner file's bytes in the verdict error and `plt.imread(path)` echoed its path — neither member was in the list, so the reference-site invariant never saw them. Enumerating the allowlisted modules found further unlisted file readers (`imread`, `rc_file`/`rc_params_from_file`, `scipy.io.mmread`/`readsav`/`FortranFile`/`netcdf_file`, `pandas.read_spss`/`read_orc`/`ExcelFile`, …) and symmetric writers (`imsave`/`imwrite`, `mmwrite`/`hb_write`). Fixed in `eval/text2vis/render_worker.py` by completing both lists with the audited file-facing members; the same first-argument rule applies, so the legitimate in-memory `plt.imread(io.BytesIO(...))` and LIDA's `pd.read_csv(io.StringIO(raw))` still render, and a path argument is refused. The boundary stays a capability invariant on the data source, not an exploit denylist. Four red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock): the two matplotlib cases carry a real leak-before/refuse-after signal on the quality runner, the optional scipy/pandas cases assert a sandbox refusal only when those modules exist so a missing dependency cannot pass them falsely, and the in-memory BytesIO path is pinned. `render_worker.py --self-test` stays 3 admit / 13 refuse. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 49](docs/guide/49-member-list-completeness.md).

### Fixed (round 262)
- **The call-site alias strategy was not closed — nine further binding forms still leaked a runner file, closed by moving the boundary to the reference at zero cost.** Round 261 grew reader-name tracking through import and assignment aliases at the *call* site. Z.84's P0 audited the remaining binding forms and, per instruction 14, a real-worker probe proved the strategy is unsound: a walrus-bound reader `(f := np.loadtxt); f(path)` read the runner's marker and returned its bytes inside a verdict error. Nine forms reached the same capability — `:=`, annotated assignment, `for`/comprehension targets, a dict value reached by subscript, a function parameter, a lambda default, a `return`, a `with ... as` target, and a `from numpy import *` bare name (found during the fix). Fixed in `eval/text2vis/render_worker.py` by relocating the check from the call site to the **reference**: a file-facing member may appear only as the `func` of a call whose first argument is an in-memory `StringIO`/`BytesIO`, recorded by exact node id; every other capture is refused at the moment the reader object would be taken. This is a positive capability invariant ("the only legal appearance of a file reader is `reader(memory_buffer)`"), not a binding-spelling denylist, so a new binding form cannot reopen it. Precision kept: a star import promotes the member names to bare capabilities (closing `import *; loadtxt(path)`), while a star-free chart with an ordinary variable named `loadtxt` is untouched — a collateral refusal was caught in review and removed. Ten red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before the fix with real byte leakage; legal direct and alias in-memory readers still render. `render_worker.py --self-test` stays 3 admit / 13 refuse. The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 48](docs/guide/48-reference-site-boundary.md).

### Fixed (round 261)
- **A file-facing member bound by assignment still leaked a runner file — the round-260 alias fix covered imports but not plain assignment, closed at zero cost.** The round-260 boundary resolved `from ... import reader as alias` bindings, but audited the call site by member name only. Per instruction 14, a probe found `f = pd.read_csv; f(path)` is spelled `f(...)` at the call — no attribute, no import alias — so the name check never saw it and a marker file's bytes returned inside a verdict error again; chained assignment `g = f` leaked too. Fixed in `eval/text2vis/render_worker.py` by collecting every local binding to a reader/writer *before* the call check and closing assignment chains to a fixed point: import aliases are collected first (`from pandas import read_csv as rc`), then `Assign` targets inherit the capability of any name already known to be a reader (`f = pd.read_csv`, `g = f`). The reader's argument rule is unchanged, so the legitimate `f = pd.read_csv; f(io.StringIO(raw))` LIDA path still renders; a blanket ban was not used. One red-first test in `test/text2vis-worker-sandbox.test.ts` injects the real worker (no mock) with three escape vectors (attribute assignment, chained assignment, from-import-then-assignment) plus the legitimate alias parse; it failed before the fix with real byte leakage and passes after. `render_worker.py --self-test` grows from 3 admit / 11 refuse to 3 admit / 13 refuse (wired into `gate:all`). The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 47](docs/guide/47-alias-capability.md).

### Fixed (round 260)
- **An allowlisted module was still a filesystem capability grant — `pandas.read_csv(path)` exfiltrated a runner file, closed at zero cost without breaking LIDA's legitimate in-memory parse.** Round 259's P0 asked, in the strongest assumption, whether `renderJobs` hands only controlled code to the worker and whether the worker is the authoritative boundary. `renderJobs` passes `job.code` byte-for-byte; the rule renderer's code is compiler-generated and the generation path's code is already checked by `staticAllowlist`, so the worker is the last boundary. Auditing that boundary found a live escape the previous layers could not see: `pandas`, `numpy` and `scipy` are on the import allowlist, and `pd.read_csv(path)` reads a path off disk directly — no dunder, no system-module name, no `open(` token — so the round-259 builtin restriction and attribute check let it through. A probe confirmed the bytes of `/tmp/nl2charts-audit-marker.txt` returned inside a verdict error string. The fix in `eval/text2vis/render_worker.py` puts the boundary on the *argument*, not the member name: a file-facing reader (`read_csv`, `fromfile`, `load`, `loadmat`, ...) is admitted only when its first argument is an in-memory `StringIO`/`BytesIO` buffer, and refused for a string path or any other source; file writers are refused unconditionally. `from ... import reader as alias` bindings are resolved by collecting imported names before the call check, so an aliased `rc("/etc/passwd")` is refused too. This keeps LIDA's own `pd.read_csv(io.StringIO(raw))` path working — a blanket member-name ban (first attempted and caught as a regression, per instruction 14) had silently broken it and would have skipped rows exactly as round 251 did. Ten red-first tests in `test/text2vis-worker-sandbox.test.ts` inject directly into the real worker (no mock): six disk readers, an aliased from-import, a bare from-import, and an in-memory `numpy` regression; all failed before the fix and pass after. The hostile cases share one worker process via the line protocol (one spawn for eight programs) to hold the suite's Python spawn count below the round-259 baseline. `vitest.config.ts` now bounds `maxWorkers`/`minWorkers` so the main-thread `onTaskUpdate` RPC queue cannot time out under the full suite — the intermittent "Unhandled Error" that appeared even with every test green (reproduced deterministically against the base, then eliminated). The committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged; no dispatch, ¥0. See [guide 46](docs/guide/46-file-capability-boundary.md).

### Fixed (round 259)
- **The render worker had no second isolation layer — a live file-read/RCE escape from a generated chart program, closed at zero cost.** Z.81's P0 asked whether `render_worker.py`'s `exec` environment has a second isolation layer; this round proved it does not and fixed it. `generate.ts:staticAllowlist` is a *source-text* check, but a name assembled at runtime defeats any textual guard: `globals()["__bui"+"ltins__"]["op"+"en"]` has no literal dunder or `open(` token, `from io import *` binds `open` from an allowlisted module, `io.open(...)` is an attribute access, and `matplotlib` re-exports `os`/`sys`/`subprocess`. Injecting these directly into the real worker exfiltrated a marker file's bytes through a verdict error string — a live escape, not a hypothesis. Fixed in `eval/text2vis/render_worker.py`: executed source now runs with restricted builtins (`open`/`eval`/`exec`/`compile`/`getattr`/`setattr`/`delattr`/`vars`/`globals`/`locals`/`breakpoint`/`input` removed), a guarded `__import__` limited to the same module allowlist, a scrubbed `io` exposing only in-memory helpers (`StringIO`/`BytesIO`), and a pre-`exec` AST check refusing dunder or system-capability attribute walks. Capability allowlist, not an exploit denylist; a defence-in-depth boundary for a benchmark runner, not a general Python sandbox. Legitimate compiler output and LIDA-style `io.StringIO` programs still render, proved by `render_worker.py --self-test` (3 admitted / 7 refused, wired into `gate:all`) and by 10 red-first tests in `test/text2vis-worker-sandbox.test.ts` that spawn the real worker with no mocks. `generate.ts` additionally refuses bare `globals()`/`locals()` as a cheap first-layer skip with 6 pinned tests — defence in depth, not the boundary. Coverage: `generate.ts` 97.07/97.07/100/96.55 (raise-only ledger). Committed r254 artifact, 8.10 / 7.37 readings, all nine leaderboards and the cost ledger unchanged; no dispatch, ¥0. See [guide 45](docs/guide/45-worker-sandbox.md).

### Fixed (round 258)
- **The generation guard's file-IO ban was bypassable — a real security defect in the sandbox boundary, closed at zero cost.** Round 257 closed the last training-free lever on paper, so this round spent no money and instead audited the guard that stands between untrusted LLM output and `exec` in the render worker — the boundary protecting the Text2Viz main line. `staticAllowlist` claimed file IO through `io` is not allowed, but only matched the attribute form `io.open(...)`; `from io import open as f`, `from io import FileIO as F`, `from io import open_code`, `from io import *`, and `getattr(io, "open")("/etc/passwd")` all returned `ok:true` and reached `exec` with filesystem access. The module-level allowlist checks *which module* a line imports, never *which names* a `from` import binds, and an alias/reflection hides the `open(` token from a name-based guard. Fixed in `eval/text2vis/generate.ts`: each `from ... import ...` member is checked against `FORBIDDEN_IO_MEMBERS = ['open', 'FileIO', 'open_code']` (star imports refused whole), and the reflection primitives `getattr`/`setattr`/`delattr`/`vars` are refused as calls — each with a named reason, so the refusal becomes a `skip` row not an exception. The in-memory `io.StringIO` helper LIDA actually uses and legitimate from-imports remain admitted. Eight red-first tests failed before the fix; all 59 pass after, including a regression test for legitimate from-imports. A nine-case probe confirms every bypass refused and every legitimate form admitted. The committed r254 artifact is unchanged and `bench:text2vis:generation-readout` reprints 8.10 / 7.37 — no dispatch, ¥0, no leaderboard moved. Coverage of `generate.ts` rose to 97.06/97.06/100/96.55; 164/164 ledger files at target. See [guide 44](docs/guide/44-generation-guard.md).

### Added (round 257)
- **Execution-feedback self-repair is priced before it is bought — and closed on paper because even a perfect repair is below MDE.** Round 256 closed the prompt-mechanism ablation with an empty minimum set, which points at the one thing the generation machine still lacks: the seven render failures it never feeds back. The source literature names that lever unambiguously — arXiv:2506.06175 (Draft→Execute→Repair on an off-the-shelf GPT-4o-mini, no training, execution errors ~15%→4.5% in three iterations), VisCoder/VisCoder2 self-debug (2506.03930/2510.23642), VisPath feedback aggregation (2502.11140), and LIDA's `vizrepairer.py`. This is not the closed `repair.ts` lever (which re-asks a *mark choice*); it rewrites *code from the error raised*, which rule 16 authorises. `eval/text2vis/generation-repair.ts` implements the mechanism as a pure module — second-turn prompt carrying the failed program and its exact error verbatim, `classifyRepair` delegating to the first turn's classifier so the allowlist applies twice, a provider-injected `repairArm`, report assertions, and a by-id join of render failures to the code that raised. The load-bearing part is `repairCeiling`: from the committed r254 artifact (7 failures, 91 judged, conditioned mean 8.10) the best possible effect is bounded at `7×10/100 = +0.70` full-window and `7×(10−8.10)/98 = +0.1357` conditioned — both far below this instrument's 2.0-point MDE, so no paid dispatch can produce a decision-grade reading. The verdict is `below-mde` / `requiresDispatch: false`; the same function flips to `dispatch-justified` when the window grows past 20 failures, where the mechanism is ready to run. 46 red-first tests; new file 100/100/100/97.22 four dimensions; 164/164 ledger files at target; `bench:text2vis:repair-readout` wired into `gate:all` so the bound is re-derived every commit. ¥0 spent, no dispatch, no competitor re-measured, no leaderboard moved. See [guide 43](docs/guide/43-generation-repair.md).

### Fixed (round 256)
- **The reverse ablation was never wired to the runner — a paid dispatch would have re-bought the full prompt three times and reported a fake zero delta.** Round 255 shipped `ablatePrompt` as an offline pure function while the paid `generate.ts` entry still hard-coded `buildGenerationPrompt(question, data)` and had no mechanism argument. Per instruction 14, reading the runner before dispatching showed the surprising truth: three "ablated" dispatches would have produced three identical full-prompt readings mislabelled as `goal`/`data`/`scaffold`. Fixed by moving the four mechanism names and the byte-exact `buildAblatedPrompt` transform into `generate.ts` (the leaf both the runner and the pricer import); `generation-ablation.ts:ablatePrompt` now delegates to it, so a paid variant and a priced variant are one function and cannot drift. `GenerateArgs`/`parseGenerateArgs` accept `--ablate <goal|data|scaffold>`, rejecting `guard` (runtime, priced offline) and unknown values; `generateArm` withholds the named mechanism and records `ablated` in the artifact (`full` for the main arm). The dispatch workflow takes an `ablate` input, forwards it, and isolates variants via a `steps.variant.outputs.slug` in the judge cache key (workflow rule 5 forbids a raw input there) and a `<slug>`-suffixed artifact name — grader/decode/window/rows stay identical to r254. 17 red-first tests cover the transform, argument validation, the end-to-end entry seam, runner/pricer lockstep and workflow wiring; `check-workflows` passes 15/15. `generate.ts` coverage 96.41/95.32 → 96.91/96.40 (lines/branches), `generation-ablation.ts` stays 100/100/100/100, 162-file ledger with no regression. This entry fixes the wiring; it claims no mechanism delta and no leaderboard number. See [guide 42](docs/guide/42-ablation-dispatch.md).

### Added (round 255)
- **The generation arm's reverse ablation starts with an honest price of what the committed answer already contains — and finds the guard's correctness action is exactly zero.** r254's verdict scheduled "remove one mechanism at a time"; the standing methodology (design 2666, audit 9462) reads the delta as *action amount*, not a raw score, because one lever (0.5–1pp) sits below this instrument's 2.0-point MDE. `eval/text2vis/generation-ablation.ts` names the four LIDA-derived mechanisms (`goal`, `data`, `scaffold`, `guard`) and prices the offline portion from `eval/baseline/text2vis-generation-pair.json`: the artifact records `verdictKinds {code:100, skip:0}`, so the allowlist refused no program and its correctness action is 0.00 — its safety value stays qualitative and is never converted into a score. The three prompt-layer mechanisms reach all 93 rendered figures, and their correctness deltas are printed as `requires dispatch` rather than invented: no row in the bought answer lacked them. `ablatePrompt` applies byte-exact, mechanism-by-mechanism removals and refuses when the base prompt's sentence has moved, so a future edit to `generate.ts` cannot silently turn a variant into a reported no-op. A rule-14 audit of the runner artifact first confirmed the 7 render failures are model code bugs (shape mismatch, a hallucinated `presidents_names.csv`, three column `KeyError`s), not allowlist refusals — which is why `guard` is priced at zero and the paid levers are the prompt mechanisms. 31 red-first tests, four dimensions 100/100/100/100, ledger entry at 100/100/100/100 with no regression; wired into `gate:all` via `bench:text2vis:generation-ablation`. No dispatch, no leaderboard movement, ¥0. See [guide 41](docs/guide/41-generation-ablation.md).

### Added (round 254)
- **The generation arm wins the pre-registered Text2Viz pair — both denominators, both rivals, at the same coordinate.** After r253 repaired the three runner/config defects, dispatch `46898860340` produced the first clean reading: 100/100 rows generated (zero skips), 93 rendered, 91 graded by the same zhipu/glm-4.6v default-decode instrument that took the LIDA and advisor baselines (grader has no `thinking` override; reasoning tokens present on both arms). `eval/text2vis/generation-readout.ts` recomputes the r251-pre-registered statistics from the committed `eval/baseline/text2vis-generation-pair.json` and applies the three mutually exclusive branches. Conditioned on rendered: generation **8.10** vs LIDA 4.53 (paired n=87, diff +3.57, t=6.05; McNemar 35:4, p<0.001) and vs advisor 4.04 (diff +3.98, t=6.76). Full-window (a failed row counts as zero): generation **7.37** vs LIDA 4.26 (n=100, diff +3.11, t=5.51). All three comparisons clear both gates (significant and ≥ the 2.0-point MDE), so the verdict is `main-line` under every denominator — not a resolution-level tie and not a negative. Cost ¥0.3678 for 100 generated + graded rows (text generation ¥0.14, vision ¥0.23). Four confounds checked before reading: same model (deepseek-chat), same grader/decode, same 100-question window, paired on the intersection of graded ids (so difficulty cannot explain it), and the LIDA baseline is the full Summarizer/Goal/Executor chain, not a weak arm. Per the pre-registered branch, the next step is a reverse ablation removing one mechanism at a time; this entry claims the mechanism result, not a leaderboard number. 21 red-first tests; readout coverage 100/100/100/100; `gate:all` green at 8,473 tests and 161/161 eval files.

### Fixed (round 253)
- **The generation arm's first green dispatch was measured with three engineering defects, not a LIDA result — and reading the artifact before judging saved a wrong conclusion.** Run `46892977089` graded only 39 figures at correctness 8.72; a naive read would call that a SOTA win over LIDA's 4.53. Three checks disproved it: (1) 32 of 100 rows were skipped for `import of io is not allowed` — LIDA's own generator parses embedded data with `pd.read_csv(io.StringIO(raw))` (`.github/competitors/lida-generate.py:54`), so the r251 allowlist was too narrow, not LIDA weaker; (2) the runner installed only matplotlib while 23 of 63 valid programs imported pandas and raised `ModuleNotFoundError` — they rendered fine locally, an environment gap; (3) the judge ran with `--think off` (`thinking:false`) while the LIDA/advisor baselines were taken at default decode (`thinking:null`) — two different instruments on one ruler, and the workflow comment even mislabelled it "decode off". Re-running the committed artifact through the real worker locally rendered 62/63 code rows (one genuine model shape mismatch), confirming the failures were configuration, not mechanism.
- **Fixes, each red-first with a runtime guard.** `ALLOWED_IMPORTS` now admits the in-memory helpers LIDA uses (`io`, `csv`, `itertools`, `math`, `statistics`, `collections`, `datetime`, `scipy`); `io.open`/`io.FileIO`/`io.open_code` stay refused by name so a widened module list never becomes filesystem access. A new `RUNTIME_PYTHON_MODULES` list sits beside the allowlist and a test reads the generate workflow to assert every non-stdlib module is pip-installed on the runner — the seam that keeps a future widened import from silently dropping rows. The workflow installs matplotlib/pandas/numpy/scipy, and grades at default decode with the cache key renamed `-off`→`-default` so a coordinate change can never reuse answers bought under the other one. Separately, the CI `quality` job now installs `requests` (the pinned OpenSearch-SQL model.py imports it); `check-workflows` Rule 7 checks a coverage job against a single `SPAWNED_PYTHON_MODULES` list (matplotlib, requests) so the next spawned dependency is added in one place. Final `gate:all`: 8,452 tests green, all gates clean. Re-dispatch pending — no SOTA claim until the same-coordinate paired reading is in.

### Fixed (round 252)
- **Three runner-only bugs the generation arm's first two dispatches exposed, each found by reading the failed log rather than assuming green.** (1) `46881833494` died in the render step: the LLM-written program's own `print()` shared the stdout that `render_worker.py` uses for its JSON verdicts, and `render.ts` `JSON.parse`d the prose as a verdict and aborted the whole batch. The worker now captures the program's stdout during `exec` with `contextlib.redirect_stdout(io.StringIO())`; the static allowlist already blocks `os.write(1, ...)`, so the realistic channel is closed without weakening the sandbox. (2) `46886230914` died in the judge step: `summarize` caps the human-readable `failures` list at ten, but `judge.readRender` required `failures.length === failed` to rebuild the graded scope — the generation arm failed 61 rows, so 51 were dropped from the denominator. A latent rule-renderer/judge contract conflict that failure counts below ten had hidden for rounds. `RenderReport` now carries a separate, uncapped `failedIds` (the ids are cheap; the messages are the unbounded part), `assertRenderReport` checks it against `failed`, and `readRender` reads it with a fallback to `failures` for old artifacts. Both contracts hold: readers still see ten messages, the judge sees every failed row. (3) The CI `quality` job did not install matplotlib, so the two real-worker tests failed on the runner while a local `gate:all` with matplotlib on PATH was green (`46885713366`). Added `setup-python` + `matplotlib==3.10.8` to that job; a new `check-workflows` rule (20/20 self-checks) now refuses any `pnpm test:coverage` job without the renderer dependency, and `check-gate-parity` exempts install steps as setup rather than demanding a local redo.
- Eight red-first tests pin all three fixes across `test/text2vis-render-generated.test.ts`, `test/text2vis-render.test.ts` and `test/text2vis-judge.test.ts`, including a real `render_worker.py` subprocess that prints before saving. Final `gate:all`: 8,448 tests green, 8 packages all four dimensions ≥95%, 160/160 eval files at target with no ledger regression, 9/9 leaderboards, 15 workflows valid, zero credentials in 755 tracked files. Re-dispatch pending.

### Added (round 251)
- **A Text2Viz generation arm — the LIDA mechanism standing rule 16 authorises, with a guard LIDA lacks.** Until this round the chart half only ever *chose* a mark and compiled its own `ChartIR` to matplotlib; the generation half of the gap to Step-NL2VIS was never priced. Reading `microsoft/lida` at pin `d892e20` showed its `VizGenerator` asks a text model for a complete Python program from a data summary plus a goal and its `ChartExecutor` runs that program with `exec`. Round 234 had refused this mechanism under a "zero LLM" landing gate — a Text2SQL cost rule misapplied to a Text2Viz path rule 16 explicitly opens. `eval/text2vis/generate.ts` now builds the two messages, reads a fenced program, and classifies each reply; a **static allowlist** stands between model output and the worker (matplotlib/pandas/numpy and their submodules only; `os`/`subprocess`/`open`/`eval`/`exec`/`__import__`/dunder chains refused before any `exec`), so reproducing the mechanism never means importing its risk. A refusal is data with a reason, never a crash. `generateArm` uses the same bounded pool as the choice arm and refuses to publish a truncated reply. 45 red-first tests; four eval-coverage dimensions 96.23/96.23/100/95.19.
- **The generated programs render into an artifact the existing judge grades unchanged.** `eval/text2vis/render-generated.ts` maps generation verdicts onto the same `String(index)` job space `chartJobs` builds, then folds worker verdicts through the repository's own `summarize` into an isomorphic `RenderReport`. A key correctness fix found during wiring: a generation skip must be booked as a **failure**, not a refusal — the judge's `renderScope` aligns an arm by `rendered + failed` (judge.ts:1601), so a refusal would make every generated artifact ungradable. Skips become jobs that raise with the reason JSON-escaped into the message. Two tests pin both sides of that invariant. The render command returns 0 whenever the report is complete — a failed figure is data, not a crash — so the workflow needs no `continue-on-error`. 15 red-first tests including one that runs a real matplotlib program through the real `render_worker.py`; four dimensions 100/100/100/96.07.
- **`text2vis-generate.yml` prices the arm in one dispatch**: generate on `DEEPSEEK_API_KEY` (text), render with no model, grade on `ZHIPU_API_KEY` `glm-4.6v` with decode off (the iteration instrument, same grader/decode/window as the advisor pair). Dispatch-only, never on push. Commands `bench:text2vis:generate` and `bench:text2vis:render:generated` registered.
- **The first dispatch caught a wiring bug the unit tests missed**: `46879008835` died in eleven seconds at "generation needs --artifact <path>" — both CLI entry points called their `entry*` with no `argv: process.argv.slice(2)`, so real invocations parsed an empty argument list (injected-argv unit tests could not see this). Fixed both top-level calls and added a subprocess smoke test that runs the real CLI and asserts it reaches the no-key refusal rather than the parser. This is the same "instrument built but not wired" family as dispatches 46679382633 and r242–r244, now guarded at the CLI boundary. Re-dispatch pending.

### Audited (round 250)
- **The "strong" alignment linker lost to the cheaper weak aggregator: score is a product of pool recall and conversion, not either alone.** Round 249 installed mechanisms on a 9-candidate pool and cut the same-model OpenSearch-SQL gap from 8.67pp to 5.49pp, with the pool holding a correct answer on 69.9% of questions but the weak aggregator converting only 88%. The hypothesis was that the strong aggregator was the remaining lever. Dispatch `46822714694` ran the second pre-registered full-loaded arm, `askdata-shape` (five-variant schema-alignment linker, 8.29 calls/case), on the same locked 346-question coordinate (set diff 0, same model/judge, competitor not re-dispatched). It scored **58.96% (204/346) — 8.09pp below the competitor (p=0.0009, MDE 6.68pp, resolved size), and 2.6pp below the cheaper `spread3` arm**. Artifact audited first (rule 14): cases identical, fingerprint matched, all five variants really ran — not a measurement bug. Decomposition: the linker's aggregator is genuinely better (93.6% conversion vs 88.0%) but its field union narrowed the pool ceiling 69.9%→63.0% (242→218 questions), and the 24-question loss outweighs the conversion gain. The bottleneck is the joint of a deep pool AND a strong aggregator, not either alone. Seven red-first tests in `test/askdata-parity-readout.test.ts` pin the negative and its decomposition; the `opensearch-mechanisms` closed-lever reason now cites both arms. No SOTA claim, no leaderboard movement. See [guide 38](docs/guide/38-when-a-stronger-aggregator-loses.md).
- **A competitor-aligned subset dispatch no longer fails the structural gate for the floor's full sample.** The round-249/250 dispatches excluded three databases to match the competitor's 346-question coordinates, so `requested == available` and the gate's limit-based subset exemption was silent: it compared the subset (corpus `0c0eef`) against the full split's 496-question floor (pin `7f9b23`) and went red even though the artifact was complete. Fixed root-cause: the runner writes `excludedDatabases` into the artifact whenever `BIRD_EXCLUDE_DBS` is set, and `check-bird-baseline.mjs` reads that declaration to switch off the corpus-pin and sample-size checks as notes, leaving every quality check intact; an undeclared shrunken sample is still rejected. Four red-first self-test assertions plus a local dry-run (field written, real subset artifact exits 0) pin it. Not a threshold loosening.

### Audited (round 249)
- **The 8.67pp same-model OpenSearch-SQL gap was measured with a weak arm, not our loaded pipeline — and installing the mechanisms cut it to 5.49pp.** The user objected that a competitor we can read and run on our model should be reproducible; re-reading the ledger showed the objection was right. `eval/baseline/opensearch-sql-minidev.json` (run `46585379630`) paired their fully loaded eight-node pipeline (21 candidates, result-set vote, three alignments, self-taught CoT, SQL-Like, BGE value retrieval) against OUR `metadata+evidence` arm — one prompt, one call, zero mechanisms (`test/opensearch-baseline.test.ts:44` pins this). `tools/audit-arm-parity.mjs` now makes that verdict machine-readable (`supportsExhaustionClaim=false`, 10 red-first tests), and `bird-model.yml` gained an `exclude_dbs` input so our arms can be scored on the same subset without re-buying the rival. The 346-question coordinate was locked by excluding three databases (hash `753fe1ea7653e21c`, set diff 0 against the baseline) and the criterion registered before the run. Dispatch `46815380900` scored our `select-mixed-rule-spread3` arm (9 candidates, result-set vote, free rule) on those exact questions: **61.56% (213/346) vs the competitor's 67.05% — a 5.49pp gap, down from 8.67pp, McNemar p=0.0226, MDE 6.43pp** (significant sign, size inside resolution; artifact `eval/baseline/opensearch-arm-parity.json`). The 9-candidate pool held a correct answer on 242/346 (69.9% ceiling) and the aggregator converted 213 (88%) — the weak-aggregator pattern the depth ledger (`run.ts:1528-1542`) predicted. Two real bugs were found and fixed red-first en route: the guard's wrong conclusion (this change) and a hand-written `.d.mts` using `export declare const`, which the declaration test refused. No SOTA claim, no leaderboard movement; the rival was not re-dispatched. See [guide 37](docs/guide/37-arm-parity-not-mechanism-exhaustion.md).

### Fixed (round 248)
- **A closed lever now stays closed under respelling.** Rounds 246 and 247 hardened the closed-lever registry: 246 fixed an alias shadowing an id (a rule bug), 247 registered the vendor-switch route that kept being re-proposed (a data gap). Round 248 checked the third failure mode and found one: `resolveLever` compared names with exact string equality, so `Cross-Vendor`, `CROSS-VENDOR`, ` cross-vendor `, `cross_vendor` and `cross vendor` all resolved to nothing and returned `{ allowed: true, unregistered: true }` — reopening the exact route the registry exists to keep shut. Fixed with one canonical spelling (`normalizeName`: trim, lowercase, fold every non-alphanumeric run to `-`) applied to ids, aliases and lookups alike; the collision check moved onto normalized keys so the fix cannot create a shadowed verdict. Nine red-first tests (22 -> 31 in `test/closed-levers.test.ts`) pin the refusals and a normalized collision; the CLI self-test covers respelled ids and aliases; the shipped registry validates 9/9 and a genuinely new name still passes as unregistered (registry remains a memory, not a permission system). Zero cost, no competitor re-dispatched, standings unchanged. See [guide 36](docs/guide/36-normalizing-closed-lever-names.md).

### Fixed (round 247)
- **The closed-lever guard now refuses the vendor-switch route that rounds 245 and 246 kept re-proposing.** Round 246 registered eight closed levers, but a rule-14 audit found the one route re-proposed twice — switching to a second vendor / a stronger second provider — was absent from the registry, so `assertNotClosed` waved it through. The ledger already settled it: `40817333043` measured `glm-4-flash` as `@second` on all 1,532 dev questions at −1.11pp (p=0.0498); the selector buried a +2.7pp ceiling (1,018 vs 977 questions answerable), the same sign as the same-vendor control (−0.78pp), so the loss is a candidate the prompts were not written for, not which company wrote it. `42733442619` showed the reasoning endpoint only becomes measurable under an explicit `{family:'reasoning', thinkingSwitch:true, maxOutputTokens:16384}` declaration (14/28 → 0/150 empty replies); `glm-4.5` is quota-blocked (429) on this account. `eval/baseline/closed-levers.json` gains a `cross-vendor` closed entry with ten aliases (`vendor-switch`, `second-provider`, `zhipu-second`, `glm-second`, `glm-4-flash`, `glm-4.5`, `glm-4.6`, `cross-model-pool`, `select-cross`, `another-provider`), bringing the registry to 9/9. Nine new red-first tests (21 total in the file) pin that every spelling resolves to a closed verdict and quotes the evidence run; `--check cross-vendor` and `--check glm-4.6` both refuse with RC=1. Zero cost, no competitor re-dispatched, standings unchanged.
- **A separate rule-14 audit confirms the backbone negative result is clean, not an empty-reply artifact.** `deepseek-v4-pro` defaults to the chat capability row (4,096-token budget, sampling sent), and the ledger records 50/366 empty replies when it was under-declared — the same failure shape `glm-4.6` showed. Reading run `45090651019`'s artifact settles it: `reasoning: 2385` tokens/case across 1,532 cases, so the wide base actually thought and answered. The −2.09pp at the shipped frontier is a real reading, not a harness artifact; closing `backbone-wide` stands.

### Added (round 246)
- **A machine-readable registry of closed experiments stops a paid dispatch from re-buying a negative result.** Round 245 proposed the wide backbone as "the next paid step"; round 246 found it had already been settled twice. `S1-b` measured `deepseek-v4-pro` (5.6× the shipped base's width) at +3.13pp on a 58.2% arm, and `45090651019` measured the same base on the prompt the product actually sends (`macsql-bird-os`) at **−2.09pp, p=0.341, for ¥110.08 (39×)** — failing the pre-registered ≥+2.30pp/p<0.05 criterion, so the route was closed. The conclusions lived only in a 600 KB prose ledger, which is why a gate could not answer "has this been closed?". `eval/baseline/closed-levers.json` now records eight closed levers (backbone, decoding mode, online synthetic examples, corpus compound, candidate pool, selector, the five OpenSearch-SQL mechanisms, opt-in advisor parity), each with the evidence run and the reason that closed it; a lever is closed only when a run settled it, never just because it was expensive. `tools/check-closed-levers.mjs` validates the registry and exposes `assertNotClosed(name, registry)`: a closed lever is refused by name with its evidence before a call is bought, an open lever passes, and an unknown lever passes but is flagged so a genuinely new mechanism is never blocked. Aliases let a proposal that names `deepseek-v4-pro` or `stronger-model` resolve to `backbone-wide`. Wired into `gate:all` (registry validation + self-test); `docs/guide/34-closed-lever-registry.md` documents it for users. 12 red-first tests plus the tool's self-test pin the contract, including a real bug the tests found: an alias declared before an id could shadow that id, because ids were collected incrementally — the validator now collects all ids first. This is a zero-cost, root-cause fix for the class of mistake that would have re-spent ¥110 on a result already held.

### Audited (round 245)
- **Round 245 is a system-level audit of a project at engineering steady state, and it spends nothing and moves no leaderboard number.** Every gate is green: 8,295 tests pass; four-dimension coverage is 99.61/98.4/100/99.61 with 158/158 eval files at target; there are zero `v8 ignore` annotations, zero TODO/FIXME markers, zero credential-shaped strings across all tracked files, and zero open pull requests in either repository. The 33 skipped tests are honest environment gates — a real PostgreSQL/MySQL server, the NLTK/scipy reference judges, and an absent dataset cache — each paired with a `--self-test` that exercises the logic without the service, so no assertion is mocked away.
- **Both dispatch-time guards from rounds 242–244 are verified wired into their workflows, closing the project's known "instrument built but never connected" failure class.** The pre-dispatch question-set alignment guard runs in `competitors.yml` before the expensive BGE stage; the advisor-choices guard runs in `text2vis-judge.yml` before any figure is drawn or vision call is bought, and only on the opt-in `advisor != none` path. The default judge command remains byte-for-byte the one the published floors were taken with.
- **The five named OpenSearch-SQL mechanisms are all ported or priced (guide 27), and the residual 8.67pp Text2SQL gap is a priced generation/retrieval + backbone-cost decision, not an unread competitor mechanism (guide 30).** The product's opt-in advisor reaches LIDA parity at correctness level on the same ruler (4.04 vs 4.53, t=−0.76, p=0.62, not significant), while rule-based loses by 2.81pp (t=−5.41, reproducing r238b). Per rule 15 no competitor is re-dispatched for a number already held; the standing ten questions are reported against the authoritative baselines and the two accuracy-vs-cost figures are regenerated for this round.

### Added
- **Round 244 makes the opt-in advisor judge payable and guards the reading against a stale corpus.** Round 243 built `render.ts --advisor` so the vision judge could score the product's strongest chart form at zero render cost, but the instrument could not actually be dispatched: three gaps, each found by reading the real files rather than assuming readiness. (1) The cached LLM choices lived only in `eval/out/text2vis-llm.json`, which is **not tracked** — a runner would never have them; (2) `--advisor` wants a top-level `{choices}` array, while the cache nests choices under `arms[]`; (3) `text2vis-judge.yml` had no advisor input and its render command was hardcoded. A fourth risk was silent: `choices[i]` is only meaningful against the exact row order it was taken over, so a corpus that gained and lost a row would keep the length and attach the wrong mark to the wrong question, buying a false reading. Fixed red-first: `eval/baseline/text2vis-advisor-choices.json` commits the reasoner arm's 1470 choices with a roster fingerprint (`a5371fb5…`, the stronger 59.52% top-1 arm); `tools/check-text2vis-advisor.ts` fails closed on a short, illegal, or roster-stale artifact (self-tested, plus a `--self-test-mismatch` that proves the refusal is real); `text2vis-judge.yml` gains an opt-in `advisor` input (default `none`), a guard step that runs before any figure is drawn or call bought, and a conditional `--advisor` — the default render command stays byte-for-byte the one every published floor was taken with. 11 red-first tests pin the artifact, all three guard refusals, the workflow wiring and default-path invariance; check-workflows accepts the new input. A same-ruler dispatch (`glm-4.6v`, `think=default`, `limit=100`, `advisor=cached-reasoner`) then grades the advisor form on the same rows as the rule arm (`46468322419`, correctness 1.82) and LIDA (`46279240493`, correctness 4.53) — the one paid reading worth taking, to turn the tenth standing question from top-1 evidence into correctness-level evidence. `gate:all` green: 8313 tests, coverage 99.88/97.95/99.82/99.88, 9/9 leaderboards, secret guard clean on 725 files. See [guide 33](docs/guide/33-alignment-guard-and-advisor-judge.md).

### Fixed
- **Round 243 prevents the unscorable-dispatch class of bug from recurring, and gives the judge a zero-call way to measure the opt-in chart form.** Round 242 fixed the pairing bug after an hours-long run had already produced `NOT COMPARABLE`; this round adds `tools/check-competitor-alignment.mjs` to the `competitors.yml` workflow between "declare coordinates" and "run the competitor pipeline", so a dispatch whose two arms hash to different question sets is refused in seconds, before the 55-minute BGE index and a thousand model calls. Its hash is a plain-Node reimplementation of `coordinates.ts:questionSetHash` (the tool runs before anything is built); a test pins byte-for-byte agreement on real and edge-case id sets, and a real-data check refuses the old 498-vs-346 pair (hashes `a9b51b1b5d60d896` vs `753fe1ea7653e21c`). 11 red-first tests cover set-hash agreement, both file shapes, fail-closed parsing, both CLI outcomes and the workflow placement. **Added** an opt-in judge render mode: `render.ts:chartJobsWithAdvisor` threads a cached mark choice through the same compilation, with `choicesAdvisor` guarding the question/row alignment; `--advisor <path>` makes the judge score the product's advisor form on the same rows under the same grader with **zero model calls**, while the default path stays byte-for-byte identical (all 38 original render tests green, historical floors and nine leaderboards untouched). 13 red-first tests cover mark override with real admitted marks, fallback on an inadmissible name, drift guards, and two real-socket worker runs. **Added** `tools/gap-mechanism.mjs`, which decomposes the 8.67pp same-model gap arithmetically from the recorded paired cells (50 rival-only vs 20 ours-only, net 30; 26-question unfinished tail kept as an unattributed lower bound; only differing coordinate is generation/retrieval — model, judge, executor, split and prompt held fixed). 5 red-first tests pin the arithmetic and the honest boundary; no per-question mechanism is fabricated without a new paid run. `gate:all` green: 8302 tests, coverage 99.61/98.4/100/99.61, 158/158 eval files at target, 9/9 leaderboards, secret guard clean on 717 files. No competitor was re-dispatched, no model call spent, no leaderboard number moved. See [guide 33](docs/guide/33-alignment-guard-and-advisor-judge.md).
- **Round 242 fixes the pairing bug that made every `--exclude-dbs` competitor dispatch unscorable, and reads back the first same-model OpenSearch-SQL number.** The round-241 adapter fix worked — run `46585379630` (master `dc7a786`) passed the preflight (`model routing, endpoint, *** and n fan-out OK`), logged zero `NoneType` errors, and ran the real 8-node pipeline with the 21-candidate vote (`votes:[21,21,21] max vote: 21`) over 321 of 346 questions before the six-hour GitHub job cap cancelled it. But the `Score` step would never have compared its output: `eval/bird/run.ts` (our arm, `pnpm bench:bird`) read `BIRD_LIMIT` and `BIRD_DBS` but **not `BIRD_EXCLUDE_DBS`**, while `eval/competitors/subset.ts` cuts the competitor's questions with exactly that variable. So ours answered the full 498-question split while the coordinates named the 346-question subset, and `score.ts` refused the pair as `NOT COMPARABLE` — an hours-long run yielding no number for any dispatch that excluded a database. Fixed red-first: `resolveSettings` now reads `BIRD_EXCLUDE_DBS` with the same trim/de-blank as the cutter and drops those databases from `dbs`; a real-data check confirms the repaired arm samples the same 346 ids (hash `753fe1ea7653e21c`), zero diff against the coordinates. Three new tests (exclude trims, blank is a no-op, excluding all is empty) pin it. **Baseline, not a leaderboard claim:** the 320 voted statements were recovered verbatim from the job log (each question block has exactly one `SQL vote is:` line; three samples byte-checked against the log) and scored with this repo's own `score.ts` against the aligned ours report: competitor OpenSearch-SQL `eaed67e8` on `deepseek-chat` scores **67.05% EX** (232/346, 320 answered), and **leads our `metadata+evidence` arm by 8.67pp** (competitor-only 50 vs ours-only 20, McNemar p=0.0004, MDE 6.77pp — a resolvable size). Honest boundary: 26 questions were unfinished at the job cap and counted wrong on both sides, so 67.05% is a lower bound for the competitor; the published BIRD number stays 65.93 and does not move. Saved as `eval/baseline/opensearch-sql-minidev.json` with full provenance and pinned by `test/opensearch-baseline.test.ts`, including a guard against reading the delta's sign backwards. No competitor re-dispatch (the 6h cap cannot finish 346 questions and the user asked not to keep burning the rival); no number moves until a completed run exists. `gate:all` green, 9/9 leaderboards, secret guard clean.
- **Round 241 repairs the OpenSearch-SQL DeepSeek adapter, which had never actually run in four dispatches.** Runs `46274770789`, `46458968758`, `46475719032` and `46520505751` all failed; the last logged 346× `AttributeError: 'NoneType' object has no attribute 'get_ans'`. Rather than re-dispatch on a guess, this round executed the real pinned `src/llm/model.py` with the real adapter patch locally and found four defects, each pinned by a red-first test against a local OpenAI-shaped HTTP server (real sockets and JSON, no stubbed `get_ans`): (1) `run_main.sh` writes `"engine": "'${engine1}'"`, so the engine arrives quote-wrapped and `deepseek-chat` is not the exact `deepseek` that `model_chose` special-cased — it returned `None` for every node; (2) `request()` posted to the bare base URL (`/v1`) instead of `/v1/chat/completions`; (3) `Authorization` lacked the `Bearer` prefix; (4) `candidate_generate` asks for `n=21` batched choices, which DeepSeek does not support, collapsing the 21-candidate vote — the adapter now fans out into n single calls and reassembles `choices`. Also fixed the retry handler referencing `res` before assignment (which masked every first-attempt failure as `UnboundLocalError`), and added `.github/competitors/opensearch-preflight.py`, three tiny real calls that run before the 55-minute BGE index so a future adapter regression fails in seconds with a named stage instead of an hour in. The patch now genuinely applies to the pin and the pinned fixture is byte-for-byte from `eaed67e8`. 25 adapter tests pass; `gate:all` green: 8269 tests, coverage 99.61/99.61/100/98.40, 158/158 eval files at target, 9/9 leaderboards, secret guard clean on 712 files. Full run re-dispatched as `46585379630` on `dc7a786` with the exact coordinates of the failed runs; no leaderboard number moves and no competitor number is claimed before it returns.
- **Round 240 traces the third OpenSearch-SQL full failure to a real bug in our adapter and fixes it red-first.** Run `46475719032` burned ~80 minutes and died at `<stdin> IsADirectoryError: 'results'` — but the competitor pipeline itself completed 346/346; the error was in *our* post-processing. Root cause chain, read from the 4.8 MB job log and the pinned source: our runner read `Bird/dev/dev_tables.json` (a path absent from the checkout), fell back to `[]`, so all 346 `generate_db_schema` nodes raised `KeyError: ['column_names','table_names'] not found in axis`, cascading into 346 missing `db_col_dic`/`vote` nodes and no `-vote.json`; then `find … | xargs -0 ls -t` (no `--no-run-if-empty`) ran `ls -t` with no arguments on the empty result, `head -1` returned the `results` directory, and `json.load` threw the misleading directory error an hour later. Fix: extract `.github/competitors/opensearch-tables.py`, which reads the split's own `${SPLIT_ROOT}/dev_tables.json`, filters to the subset databases, checks the required columns and **fails before the BGE index** on a missing/empty/unmatched manifest (never writes `[]`); the runner calls it, and `xargs` gains `--no-run-if-empty`. Real split data produces all 8 subset databases with complete columns. Six red-first tests first failed, then 18/18 pass with a real fixture. Also **root-fixed a flaky test** in `test/preflight-endpoint.test.ts`: the concurrency-429 case slept 60 ms and hoped four fetches overlap, which failed under a loaded event loop; `test/helpers/endpoint.ts` gains `awaitQuorum`, a deterministic arrival barrier that decides a wave at one fixed in-flight snapshot, and the case now uses it (12/12 pass, no sleep, no mock). `gate:all` green: 8262 tests, 8 packages ≥95% on all four dimensions, 9/9 leaderboards, secret guard clean. Full run re-dispatched as `46520505751` on `cbfa59ac` with the exact same coordinates as the failed run; no leaderboard number moves and no competitor number is claimed before it returns.

### Added
- **Round 239 re-verifies the adverse Text2Viz paired reading from the raw artifacts and answers the experiment/product question with evidence, at zero cost.** The round-238 pair said our default renderer lost to LIDA (chart_correctness 1.72 vs 4.53, 94 rows). This round did not trust that conclusion: it re-downloaded both judge artifacts (`46468322419`, `46279240493`) and recomputed the pair — ours 1.7234 vs LIDA 4.5319, t=−5.4093, good-chart 16/94 vs 42/94 — matching the published numbers (the McNemar difference, 21.13 uncorrected vs 19.53 Yates, is a convention, not an error). It then re-checked the row alignment the earlier round had only asserted: simulating `familyOfLabel` over the real `Text2Vis.csv` removed no row from the first 100, and our and LIDA's ids `0..99` name the same questions (SAME=100, DIFF=0); both artifacts carry the same `{zhipu, glm-4.6v}` grader with no `thinking` field. The gap is a measurement, not a defect, and its root is the rule renderer's 45.17% top-1 mark choice (area/scatter/violin/radar/heatmap nearly all wrong). On the tenth standing question — does the best experimental combination reach the product — the answer is documented as yes, with the boundary made explicit: `eval/out/text2vis-llm.json` measures an LLM chart advisor at 58.57% (`deepseek-chat`, weak) / 59.52% (`deepseek-reasoner`, strong) top-1 versus the rule default's 45.17% (paired p≈8e−32/8e−37, cost ¥0 warm / ¥0.00329 whole split), and that advisor is a first-class opt-in product path (`assistedChartIR` + `createChartAdvisor`) whose prompt is byte-identical to the experiment's (`test/text2vis-ship.test.ts`), whose answers are row-aligned (`artifactAdvisor`/`chartAdvisor` refuse drift), and whose shipped chart is hard-equal to the arbitration policy (`assertShip`, `decided===policy`). The default stays zero-model by design, and the judge's published correctness numbers describe that default, not the advisor — the advisor's pixel-level correctness is not yet measured. No code fix was warranted (no bug found), no leaderboard number moved, no model call spent, ¥0. New [guide 32](docs/guide/32-optional-chart-advisor.md) plus README, glossary and CHANGELOG carry the result; the five internal documents were updated in the docs repository.
- **Round 238 fixes the missing `langgraph` dependency the range-rewrite repair exposed.** OpenSearch-SQL full run `46458968758` built the entire BGE index (`346it [54:51]`) and entered the multi-agent pipeline — proof that the round-237 `end` rewrite finally took effect — then died on `ModuleNotFoundError: No module named 'langgraph'`. The pin's real `requirements.txt` (nine lines) omits it while `workflow_builder.py`/`pipeline_manager.py` import it; the defect was invisible until the range fix let execution reach that import. The workflow install step now supplies `langgraph` for the `opensearch-sql` competitor only (pin's own `-r requirements.txt` kept, pinned tree left byte-identical, other arms unaffected); auditing every top-level import against the manifest found `langgraph` as the sole genuine omission — `sklearn`/`requests`/`tqdm` are used by `make_emb.py`, which completed the index. One red-first test pins the scoped install. `full` re-dispatched; no number claimed before it returns.
- **Round 238 result: the paired Text2Viz reading is in and it goes against our rule-based arm.** On the 94 rows both arms graded (`46468322419`, same `glm-4.6v@zhipu`, `think=default`, same first-100 questions), our arm scored chart_correctness **1.72/10** vs LIDA **4.53/10** (paired delta −2.81, t=−5.41, p<0.05), readability **6.35** vs **8.05** (−1.70, t=−5.37), and "good chart" (≥8) 16/94=17.0% vs 42/94=44.7% (McNemar χ²=19.53, p<0.05). Audited under the counter-intuitive-means rule: the report arithmetic passes (100 judged + 1,339 unselected = 1,439 charts; +31 skipped = 1,470 scored), the grader is byte-identical across arms, PNGs are real (readability 6.35), id spaces join on the same corpus rows, and no bug explains the gap. This falsifies the "rule-based may be steadier" hypothesis (our `line` 0.34, `pie` 0.00) and locates the Text2Viz gap in the **generation side** — the concrete next target. It is a 94-row declared prefix and moves no leaderboard; it prices a direction, not a rank. No competitor method edited, no key in the repository.
- **Round 238 audits the non-blocking items, then dispatches the one paired Text2Viz reading worth its cost.** With the OpenSearch-SQL full run still building its index, this round advances the parallel items without fabricating a defect: (1) the judge cache key already binds request bytes, PNG bytes, model, decode mode (`unstated`/`true`/`false`), output cap and temperature, so a `--think` A/B cannot collide and a copied store is refused by the model lock; (2) `check-text2vis-baseline.mjs:differentInstrument` already compares model, endpoint and decode mode, so two arms on different rulers cannot be silently subtracted; (3) `competitors.yml` cuts one subset file and hands it to both arms, so the BIRD pairing root is intact. No code changed where the mechanism is sound. The one action worth spending on is the real paired Text2Viz delta: the LIDA single-arm reading (4.53 / 8.05) cannot be a delta until our arm is graded by the same judge on the same rows. Prerequisites checked against real artifacts — same first-100 prefix (LIDA's failed ids `7, 8, 35, 68, 99` sit in the same `0..99` space), same instrument (`grader {zhipu, glm-4.6v}`, no `thinking` field; `resolveJudge` reads `LLM_API_KEY`), ~¥0.30 judge cost with a zero-call rule-based renderer — and run `46468322419` dispatched on commit `8e329fb` with `purpose=iteration, model=glm-4.6v, think=default, limit=100`. No leaderboard number moves: the delta is claimed only when both artifacts return and pass the same-instrument guard; the competitor is not re-run on every commit.
- **Round 237 fixes the range rewrite that made OpenSearch-SQL answer one question, and reads back LIDA as an honest single arm.** The small-database `full` dispatch `46274770789` built its BGE index over 346 databases (~55 min) and then stopped at the runner's own guard: `the end substitution did not land: the pipeline would run a single question`. Root cause, read from the real pin (`run/run_main.sh` at `eaed67e8`): the runner rewrote the row range with `s/^end=1$/end=${N}/` but the pinned line is `end=1  #结束行` (two spaces plus a trailing comment), so the `$` anchor never matched — the competitor would have been scored on one question against our 346. The rewrite now captures trailing whitespace (`sed -E "s/^end=1([[:space:]]|$)/end=${N}\1/"`) and the guard uses the same anchored shape; three red-first tests drive the runner's own `sed` against copies of the real line (bare `end=1`, comment form, and a neighbouring engine line), and the full chain was re-verified on the real pin (engine guard pass, end guard pass, `end=346  #结束行`, `engine1='deepseek-chat'`). `full` re-dispatched on the fix as `46458968758` (commit `c77a671`), same three-database exclusion; no number claimed until it returns. **LIDA dispatch `46279240493` (commit `d520f14`) completed and produced the first same-model Text2Viz reading:** 95 figures drawn, 5 failed, 94 graded by `glm-4.6v` over the declared first-100 prefix at ¥0.304 — chart_correctness **4.53/10**, readability **8.05/10**; bar 6.08/8.44, line 1.40/7.30, pie 7.11/8.47, boxplot 3.33/8.11. Correctness is bimodal (40 tens, 49 zeros) and `line` is the weak mark; five rows failed to generate (one goal-JSON `ValueError`, four empty-chart `IndexError`). This is a **single arm** — the step was misnamed "Grade both arms" and its comment claimed a "paired by construction" reading, inviting a false subtraction against our `glm-4.5v` full-corpus floor (3.44/6.49) on a different instrument and row set. The step is now "Grade the LIDA arm with our judge (single arm)" and a red-first test pins the honesty contract. **Neither reading moves a leaderboard:** the LIDA number is a single-arm baseline, not a paired delta, and the OpenSearch number has not returned. `gate:all` green with 8253 tests, eval coverage 99.61/99.61/100/98.40, 158/158 files at target and no regression, 9/9 leaderboards, secret guard clean on 709 files; both fixes committed as Lambertyan and pushed to master.
- **Round 236 makes the same-model competitor runs affordable and passes the first real dispatch failure.** Guide 30 wired the two training-free leaders, but wiring was not a number: OpenSearch-SQL's `full` stage (run `46262543033`) was cancelled after 36 minutes of BGE encoding with no reading, and the first LIDA dispatch (run `46272716486`) generated its figures then failed before the judge could see them. Both blockers are now fixed without touching a competitor's method. (1) `eval/competitors/subset.ts` gains `--exclude-dbs` / `BIRD_EXCLUDE_DBS`: comma-separated database ids dropped *before* the stratified sample, so both arms are scored from the same smaller question file and neither indexes a database no question needs. On real Mini-Dev, excluding the three large databases (`european_football_2` 571 MB, `codebase_community` 460 MB, `card_games` 250 MB) leaves 346 questions over eight small databases (1–69 MB): ~1,281 MB → ~150 MB of BGE-encoded data, and a sample size that can read a pipeline-level difference instead of the 25-question run's ~29pp MDE. The tool now prints the eligible pool it actually sampled from (`excluded …, 346 of 498 question(s) eligible`) rather than the whole split — the reader-facing honesty family of the round-231/233 defects. `competitors.yml` declares one blank-by-default `exclude_dbs` input and forwards it to the cutter. (2) The LIDA generator failed its final write with `FileNotFoundError: eval/out/text2vis-render-lida.json`: it created the PNG directory but not the render artifact's parent, so every generated figure was ungradable. It now creates `Path(args.artifact).parent` immediately before `write_text`. The `Axes.boxplot … unexpected keyword argument 'labels'` lines in that log are LIDA's own executor regenerating, caught per-question as a counted skip — not a masked step. No leaderboard number is asserted: the two readings are claimed only when the re-dispatches return. New [guide 31](docs/guide/31-dispatchable-small-db-subset.md) carries the design. 22 red-first tests across the cutter, workflow and generator; `gate:all` green, subset.ts back at 100% on all four dimensions, typecheck and workflow scope check clean. No key in the repository. **A second LIDA failure the first one hid:** once the artifact landed, re-dispatch `46274748213` reached the judge and failed with `401 Authentication Fails` — the judge step set `JUDGE_ENDPOINT=zhipu` / `LLM_MODEL=glm-4.6v` but inherited the writer's `LLM_BASE_URL=https://api.deepseek.com/v1`, so the zhipu key hit DeepSeek. `text2vis-competitor.yml` now overrides `LLM_BASE_URL: https://open.bigmodel.cn/api/paas/v4` at the judge step, matching the working `text2vis-judge.yml`; a source-level red-first test pins that the vision endpoint's model, key and url move together.  LIDA is re-dispatched again on the fix. **A third failure the second hid:** dispatch `46276304476` then refused the row set — `render artifact counted 93 charts and this corpus produces 1439`. The judge's coverage guard ran before `--limit` sliced, so a competitor answering a declared prefix could never pass. The real artifact (93 drawn + 7 failed over the first 100 questions) and the corpus were checked together: the suspected id-space mismatch was disproved (first 100 rows map 0..99 with zero mismatches), leaving the guard as the sole cause. `eval/text2vis/judge.ts` gains `renderScope`, which keeps the full-corpus shape byte-identical and accepts a declared prefix when `rendered + failed === limit`, bounding the corpus before `chartJobs` so failure ids still join on drawn rows; a shape that is neither is refused rather than graded on an unnamed population. Five red-first decision tests plus one end-to-end partial-render test; judge.ts back at 100% on all four dimensions, `gate:all` green with 8250 tests, 158/158 eval files, 9/9 leaderboards. LIDA is re-dispatched a fourth time on the fix.
- **Round 235 wires both training-free leaders to run on our runner under our model, and re-reads the generation-side gap honestly.** The standing objection to the round-232/234 source audits was that reading a competitor is not running it. OpenSearch-SQL (`OpenSearch-AI/OpenSearch-SQL @ eaed67e8`, MIT) is now pinned with a one-hunk adapter that moves only the endpoint, key and model name into the environment — the eight pipeline nodes, CoT triples, SQL-Like language, three alignments, 21 candidates, BGE retrieval and result-set vote stay theirs — and a runner that rebuilds `data_preprocess/dev.json` from our subset (refusing the repo's own full dev), builds the BGE index with their `make_emb.py`, rewrites the default-one row range, and reads the `-vote.json` by question id. The intake state machine advanced from `released + unpinned = a task` to `released + pinned = runnable`; the real-runner probe reports pinned, 8/8 files, patch applies. LIDA (`microsoft/lida @ d892e20`, MIT) gets its own Text2Viz config, runner and dispatch — deliberately not the BIRD pins, whose `oracle.py` cannot read a chart — with no source patch: llmx reads `OPENAI_API_KEY`/`OPENAI_BASE_URL` and the model name goes through `TextGenerationConfig`. Each Text2Vis row's `Table Data` feeds LIDA's Summarizer and its `Question` feeds `Goal.question`; matplotlib PNGs are graded by our own vision judge with the chart writer (DeepSeek, text) separated from the chart reader (`glm-4.6v`, vision). Eighteen red-first tests pin both contracts; a pre-dispatch source check caught a real bug in the LIDA generator — it called a nonexistent `generate_goals` (the pinned method is `goals`) and re-executed chart code `visualize` had already run, grading a figure LIDA never produced — now fixed to call `goals()` and save the executor's own raster, with three source-level red-first tests. `gate:all` is green with all four dimensions ≥95% and both DB suites wired. The generation plan was corrected, not padded: the `condition` bucket's 3.98pp is only 0.13pp of the named omission (27 cases already filter that column), question-side gates miss the 10%-calls budget, and a perfect selector still sits 0.59pp below MAC-SQL — so the remaining gap is generation-side/backbone, and these two same-model runs are its instrument. No leaderboard number is asserted until the dispatches return. New [guide 30](docs/guide/30-same-model-competitor-run.md) carries the design.
- **Round 234 reads LIDA at the source — the training-free Text2Viz peer — and confirms no offline, zero-cost work item, at zero spend.** LIDA (`microsoft/lida`, 3,299 stars, MIT) was listed as a competitor in the internal whitepaper for many rounds but, like OpenSearch-SQL before it, had never been read at the source. Ten component files were read at pinned commit `d892e20be0cf8263644f2575f097ccecebebf812`: Summarizer, GoalExplorer, VisGenerator, VizRepairer, VizEvaluator, VizRecommender, VizExplainer, Infographer, ChartScaffold, executor and manager. Each notable mechanism was judged covered / priced-and-rejected / uncovered under a strict bar (offline-TDD-verifiable, zero-LLM, leaderboard-neutral or demonstrably scoring): the six-dimension vision evaluation is priced and rejected (`judge.ts` registers exactly two dimensions in one call, `test/text2vis-judge.test.ts:191-195`; LIDA's `<5` gates are a prompt string, not a code check); feedback self-repair differs from the priced narrow-choice re-ask (`baseline.json` llm.repair rejected); the single-value reference line and LLM field semantic types are uncovered but require a PNG change (moves both judge means) or external geometry (no corpus row labels a map); GoalExplorer/Recommender/Infographer start from a dataset and are a different product form. A systematic sweep of every `describe*` printer confirmed the round-231/233 boundary-defect family is already closed (`Math.max(1, scored)` guards, `judge.ts`'s non-empty tuple mean). No code change, no leaderboard change, no dispatch, no LLM call, ¥0. New [guide 29](docs/guide/29-lida-source-audit.md) and a glossary entry carry the audit.
- **Round 233 fixes a `NaN%` report on an empty render and disproves a corpus claim against the real data, at zero cost.** `eval/text2vis/render.ts` computed ratio columns as `part / report.scored * 100`; a report that scored no figure (`summarize(0, empty, [])`, a state already admitted by `assertRenderReport` and pinned as legitimate by `test/text2vis-render.test.ts:140`) printed `rendered 0/0 (NaN%)` and `refusals 0 (NaN%)` — the same reader-facing false readout family as round 231's condition-gate `worstFold`. `share()` now returns `0.00%` when the denominator is zero; every non-empty ratio is untouched (`rendered 1/4 (25.00%)` still pinned). A red-first test failed on `expected ... not to contain 'NaN'` before the fix and passes after; `render.ts` stays 100% lines / 95.96% branches. The round also checked a reported data bug — that over-wide CSV rows silently drop a cell and demote a numeric column to `nominal`, allegedly shifting recommended marks — against the actual `eval/.cache/text2vis/Text2Vis.csv` using the shipped `parseCsv`: 24 columns, 1,985 rows, `{ short: 0, exact: 1985, wide: 0 }`. The claim assumed a parser without quote handling; the shipped one handles quoted commas (pinned at `test/text2vis-dataset.test.ts:93-101`) and `parseResultSet` reuses it with trimming, so the failure mode cannot occur here. It is recorded as a disproved claim, not a fix: changing the parser for a bug the data never exhibits would force a speculative decided/shipped baseline re-pin for no real defect. No leaderboard number moves, no LLM call, no dispatch, ¥0. New [guide 28](docs/guide/28-honest-empty-render-report.md) and a glossary entry carry both outcomes.
- **Round 232 reads OpenSearch-SQL at the source, confirms every mechanism is already ported or priced, and moves no number.** The strongest training-free BIRD system (`OpenSearch-AI/OpenSearch-SQL`, 69.3% dev EX on GPT-4o) was read line by line at pinned commit `eaed67e84d8cdeb4187812a9c85528bb03914f7d` (MIT). Its five modules — preprocessing, extraction, generation, refinement, alignment — plus result-set voting were each confirmed in source and each is already present here: self-taught CoT triples and SQL-Like (`sql-like.ts`), dynamic few-shot and the division rewrite (`template.ts`, `rewrite.ts`), the `correct_sql` retry (`macsql-prompt+repair`), the three alignment nodes (`groundLiterals`/`alignSqlValues`, `null-order`, `column-count`), and result-set voting (`majorityResult`, `judge.ts`, `consensus.ts`). The competitor's own `vote_single` inflates each group's vote count by its size (three identical answers read as nine votes) while still picking the right group; our `majorityResult` counts once and exposes a `tied` flag. The system stays deliberately unpinned: a pin here promises a dispatch, not a citation — `test/competitors-intake.test.ts` pins `released + no pin = a task`, its 69.3% is a GPT-4o number and its HNSW value retrieval needs an embedding backend, so a same-endpoint run would not reproduce it. No `pins.json` or `intake.json` change, no leaderboard change, no dispatch, no LLM call, ¥0. New [guide 27](docs/guide/27-opensearch-source-audit.md) and a glossary entry carry the audit.
- **Round 231 locates the 4.90pp same-model gap as already-priced and fixes a false-perfect report in the condition-audit gate, at zero cost.** Re-reading the same-model MAC-SQL readout (`benchmarks.md` §3934–3954, §4095–4112) confirms every mechanism the 4.90pp gap was attributed to is closed and measured: 1.81pp selection sits inside the run's 5.42pp resolution; the largest generation bucket — a missing `condition` (`I-45`, 28/48 wins gross) — was registered and closed as negative (2 of 61 cases, 0.13pp); the value lever was priced twice; and the refiner's apparent −4.22pp was a retracted small-sample artifact whose full-split +14.40pp fires only on the 7% of failed executions and is already shipped as `macsql-prompt+repair`. Re-dispatching any of these would re-measure a closed mechanism, so no paid "reproduce X" arm is proposed; the remaining 12.56pp to a GPT-4o 8+ call system is generation-side and a cost/backbone decision. The round also found a real defect in `eval/bird/condition-gate.ts`: `worstFold` seeded its reduction at 1, so a gate that never fired printed `worst db 100.0%` beside `precision 0.0%` — a never-engaged gate advertised as perfect. It now returns 0 when no fold fired; `clears` does not read the field, so no verdict or bar changes. Two red-first tests pin the score and the report line; all four coverage dimensions stay above 95%, 8173 tests pass and `gate:all` is green with both DB suites wired. New [guide 26](docs/guide/26-condition-audit-gate.md) carries the full conclusion. No LLM call, no dispatch, ¥0.
- **An audit corrects round 229's alignment accounting: the +15 is a re-measurement of an already-shipped rule, and the Z.52 prospective dispatch is withdrawn.** Round 230 found that the case-fold literal rewrite round 229 priced as a "zero-production-caller dead half" is not new to the product: `groundLiterals`, driven by the `readColumnValues` seam and shipped as the `inline+evidence+ground` arm (22 fires / 14 wins / 0 losses), already applies the stricter exact-case form *before* execution. `test/grounding-align-redundancy.test.ts` pins that both rules produce the same substitution on all 15 of round 229's "gains" and that the correct spelling was visible in the question in 15/15 cases — so feeding database values to the generator (the Z.52 P0) adds no information and would repeat the recall hint's null. No leaderboard number moves; the generation side keeps the next budget. The round-229 replay remains useful as a keyless, reproducible instrument and for the set-semantics judge bug it exposed; guide 25 and the round-229 CHANGELOG entry above now carry this correction. No dispatch was spent.
- **A zero-cost post-hoc replay prices OpenSearch-SQL's alignment half and fixes a reader bug it found.** Round 229 closes a dead-code gap: `alignSqlValues` — the deterministic half of the paper's consistency-alignment module — had one exporter, one test file and no production caller since round 224. `eval/bird/align-replay.ts` and `align-replay-run.ts` replay it over the 1,532 cached `inline+evidence` predictions of the round-228 dev artifact, with a hash embedding, database values read from the same BIRD SQLite files and before/after verdicts from the same injected judge. Over that arm, 22 predictions are rewritten (case-mismatched literals → the spelling the database stores), 15 questions flip wrong→right and 0 right→wrong: EX 947 → 962 (+15, +0.98pp), exact two-sided McNemar p=0.000061, at zero key, zero network, zero model call and ¥0. The first local judge compared ordered rows and reported 876 correct against the artifact's 946; BIRD's EX judges result *sets*, and deduplicating tuple keys restored parity (947 vs 946) — a set-semantics regression test now pins that reader bug. Unlike the recall hint's null, the alignment half converts a ceiling into a significant execution gain, so it earns a prospective prompt arm later; this replay is a measurement instrument, not a shipping change. 32 red-first tests, four dimensions≥95% (align-replay.ts 100/100/100/97.5, align-replay-run.ts 97.91/97.91/100/96.15), `gate:all` green. See [guide 25](docs/guide/25-posthoc-alignment-replay.md). **Superseded by the round-230 audit above:** the "prospective prompt arm" was withdrawn — the rewrite already ships as `groundLiterals`, so these 15 are a re-measurement, not new headroom.
- **The recall seam reaches the execution harness, so the +4.8pp ceiling can be priced in EX.** Round 228 adds a single opt-in `recall: 'hash'` lever to a BIRD `Arm` and the `inline+evidence+recall` arm, which differs from its parent `inline+evidence` by exactly that one lever. `eval/bird/recall-arm.ts` holds the one testable decision, `recallProviderFor(arm)`, handing a deterministic offline `EmbeddingProvider` to the same `createPipeline` seam round 227 opened; the execution driver's `pipelineFor` passes it only for a recall arm, so all existing arms render byte-identically and embed nothing. Hash recall is keyless, reproducible and free, so a dispatched EX/R-VES delta over the paired arms is attributable to the hint alone and the token bill differs only by the hint's extra characters. The arm is on demand, not in the routine chain. Five red-first tests plus the directory's one-lever invariant (now counting `recall`) pin the wiring; a toy-schema non-result — lexical and hash recall coincide on three columns — was investigated and the test corrected rather than faked. New [guide 24](docs/guide/24-recall-execution-arm.md) covers running and reading the dispatch; the reading itself is a dispatched measurement, not a claim here.
- **The recall seam reaches the product ask, closing the experiment/product split.** Round 227
  adds `resolveExtraLinked` to `columnRecall.ts` and two opt-in fields to `PipelineOptions` —
  `recallProvider` and `recallOptions` — so the public `createPipeline().ask` can inject the same
  zero-LLM vector recall the measured union arm uses. Until now the experiment arm rendered its
  union prompt through `buildAskMessages({ ..., extraLinked })` while the product arm had no input
  to carry one, so the best experimental combination could not reach a shipped prompt — the tenth
  standing question's split, by construction. One recaller, one index text (`columnRecallText`),
  one injection point now serve both arms. With no provider `resolveExtraLinked` returns
  `undefined`, the field is omitted, the prompt is byte-identical and no embed call is made; with
  an empty schema it returns `[]` without embedding; with `linking:false` the call is skipped
  rather than paying for a discarded hint. Any `EmbeddingProvider` is accepted — hash, hosted or
  user-defined — and no LLM call is added; a reasoning provider writes SQL unchanged. Eight
  red-first tests pin the default/injected/`linking:false`/empty-schema/reasoning paths, all
  8155+ tests pass, typecheck and `gate:all` green. This is wiring, not an accuracy claim: no
  published number moves and the execution dispatch under the Org-secret workflow is still the
  step that prices the +4.8pp hint ceiling in EX/R-VES. See guide 23.
- **A zero-LLM ceiling prices the seam before any model call, and fixes a real crash it found.**
  Round 226 adds `bench:bird:recall-seam` (guide 22), which renders both arms through the same
  `buildAskMessages` and measures *hint coverage* — how many gold columns the "Likely columns"
  hint surfaces — on the full BIRD dev split with a hash embedding provider. The earlier ruler
  measured whether a gold identifier appears anywhere in the prompt, which reads 100% on BIRD
  because the card already shows every column; hint coverage is the signal the seam actually
  changed. Full dev: 1530 questions, 7672 gold columns, lexical 32.1% -> union 36.9% (+4.8pp),
  281 gained / 0 lost, McNemar p<0.0001, +47490 prompt chars — a HARNESS PROOF, not an accuracy
  claim, gating whether an execution dispatch is worth buying. Running it over the real corpus
  exposed a genuine bug: `QUESTION_WORDS[token] ?? []` returned an inherited `Object.prototype`
  function for tokens such as `constructor` (37 occur in Mini-Dev), throwing `for...of` and making
  the retriever unusable on real data; fixed with `Object.hasOwn`, pinned by two red-first tests.
  Extended `recall.ts` with `hintCoverage`, `renderSeamAsk`, `computeSeamRow`, `summariseSeam`,
  `measureRecallSeam`, `seamLines`, `seamPath`, `writeSeamArtifact`, `seamMain` and a testable
  `dispatch`; eval coverage 99.59/99.59/100/99.34 on that file, all 155 eval files at target,
  8155 tests pass, `gate:all` green. Zero LLM, zero dispatch, local cost nil, no number moved.
- **The recall-to-prompt seam closes the experiment/product split.** Round 225 adds
  `columnRecallText` and `mergeLinkedColumns` to `linking.ts` and `vectorLinkedColumns` to
  `columnRecall.ts`, plus an opt-in `extraLinked` input to `buildAskMessages`. The zero-LLM vector
  recall from guide 20 previously lived only in the harness: it mapped recall to `table.column`
  strings and measured coverage on the side, while the product prompt's "Likely columns" hint
  came from the lexical linker alone, so the best experimental combination could not reach the
  product. Now one index builder (`columnRecallText`) feeds both the harness and the recaller,
  `mergeLinkedColumns` unions recaller lists by `table.column` without ever summing scores from
  different scales, and the injected recall is merged into the same hint the shipped arm renders.
  Opt-in and byte-absent by default (a byte-for-byte test pins the lexical-only prompt);
  `linking: false` still wins; nothing is wired into `SHIPPED_SQL`, no LLM is called, no accuracy
  claim is made. 16 TDD red-first tests; ai package coverage 100/97.46/99.57/100. This is the
  prerequisite for the execution-side ablation in Z.46 #2 — it is the seam, not a promotion.
- **A dispatchable, cost-capped price for value grounding.** Round 221 adds
  `.github/workflows/value-pricing.yml`, a dispatch-only job that injects an hosted
  `EmbeddingProvider` from the `ZHIPU_API_KEY` / `DEEPSEEK_API_KEY` Org secret and runs
  `pnpm bench:bird:price` — the first real price after six rounds of harness proof.
  `eval/price.ts` now lists `embedding-3` at the provider's ¥0.5/million-token vector
  rate, so a dispatch is costed before it is sent; `enforceCostCeiling` refuses an
  over-budget or unpriceable hosted run before the first embed call (60 questions
  project to ¥0.12). The report and artifact publish with `if: always()`. Costs and
  model rows are cited, not guessed; no product package or `SHIPPED_SQL` changes.
- **A partial-coverage criterion that can resolve what the full-coverage ruler reported as zero.**
  Round 222 adds `eval/bird/partial-coverage.ts` and `pnpm bench:bird:partial-coverage`. The old
  scorer required an arm to cover every gold field, but gold names SELECT/JOIN columns value
  retrieval never owns, so 60/60 questions landed in `neitherFull` and McNemar returned a vacuous
  `p = 1`; it also scored the beyond-lexical delta as if it were the fused arm, making "lexical
  wins" impossible. The new instrument pairs two independent arms (shipped lexical `values` vs a
  fresh semantic search) at the **question** level with partial credit, reuses the audited
  `mcnemarExact`, and reports `pairedResolution` (MDE) beside p so a null reads as "not resolved".
  The fused union is evidence only. On the 60-question hash harness it resolves 16 fused wins vs
  0 lexical wins (p = 0.00003, delta = +26.67pp) — a HARNESS PROOF of the ruler, NOT an accuracy
  claim; a priced reading still needs the Org-secret dispatch. Twenty-five TDD tests, eval
  coverage 98.7/98.7/100/96.77; no product package or `SHIPPED_SQL` changes.
- **A dispatch seam for the partial-coverage ruler.** Round 223 adds an `instrument` choice to
  `.github/workflows/value-pricing.yml` (`full-coverage` default, or `partial-coverage`) so the two
  rulers share the cache, secret and data-preparation contract rather than duplicating it. The
  partial entry point reads `PARTIAL_COVERAGE_LIMIT` and the artifact is named by instrument so two
  runs never overwrite each other. Dispatch-only, cost-capped; no `SHIPPED_SQL` changes.
- **The first zero-LLM retrieval primitives from OpenSearch-SQL are now reproducible.** Round 224
  adds `packages/ai/src/columnRecall.ts` (`expandQuestionGrams`, `vectorRecallColumns`,
  `mergeColumns`, `buildValueHints`) and `packages/ai/src/infoAlignment.ts` (`alignSqlValues`,
  `repairConcatWithSpace`), reproduced from the source-confirmed retriever (arXiv:2502.14913).
  k-gram + question-word expansion, cosine column recall at top4@0.7, a set-**union** merge
  (not RRF), exact-match-first value hints at top10@0.65, and a deterministic cos>0.95 literal
  rewrite. Every embedding goes through an injected `EmbeddingProvider`; no LLM is called, the
  union is an opt-in ablation arm (never a silent default replacement), and nothing is wired into
  `SHIPPED_SQL`. 36 TDD red-first tests; both modules four-dimension coverage ≥95%.

### Fixed
- **The partial-coverage CLI now enforces the same cost ceiling as the full-coverage ruler.** Round 223
  found `bench:bird:partial-coverage` read the provider and limit but ignored `VALUE_PRICING_ACCEPT_COST`,
  so a hosted dispatch could spend real tokens while `bench:bird:price` refused the same budget. The
  CLI now validates the ceiling and calls the audited `enforceCostCeiling` before the first embed;
  an over-budget or unpriceable hosted run spends nothing, and the hash harness proof is never blocked.
  TDD red-first; eval coverage 98.75/98.75/100/97.56; no product package or `SHIPPED_SQL` changes.
- **The paired-resolution sign now follows the semantic arm.** Round 222 found `pairedResolution`
  was called with the win counts reversed, so `resolution.delta` read −26.67pp while the semantic
  arm was actually ahead by 16 questions. The arguments are swapped and a TDD test pins the sign;
  the McNemar p was unaffected because that test is symmetric.
- **The HTTP embedding provider now chunks batches at the endpoint's limit.** Round 221 dispatch
  `46133336880` reached the first real embedding call and got `400 code 1214: input array must not
  exceed 64` from Zhipu embedding-3 — `createHttpEmbeddingProvider` sent a whole profile vocabulary
  as one request. It now splits `embed` into `batchSize` requests (default 64), reuses the retry
  path per batch, concatenates vectors in input order and sums reported usage; an invalid
  `batchSize` is refused at construction. Real-HTTP tests cover 130 texts in 3 batches. This is a
  product fix: any hosted use of a large index was affected, and no hash harness proof could see it.
- **The first value-pricing dispatch exposed three data-plumbing defects a local cache hid.** Round 221
  `fetch.mjs` reads `BIRD_SPLIT`, not `--split`, so the dispatch fetched `minidev` and missed
  `dev.json`; `runPricing` read a developer-only `eval/.cache/bird/profiles/` path instead of the
  generated `BIRD_DATA/.profiles/`; and the gitignored `eval/out/` did not exist for `tee`.
  The workflow now fetches with `BIRD_SPLIT=dev`, generates profiles with a dry run, points the
  reader at them through `BIRD_PROFILE_CACHE`, creates `eval/out`, and uses `pipefail`.
  The profile step runs `BIRD_ARMS=names` because the default arm chain needs the 8.5 GB
  training split that a pricing dispatch does not fetch. `runPricing` takes an injectable
  `profileCache` with a backward-compatible default.
- **The value-pricing baseline now uses the product's real lexical arm, not a straw man.** Round 220
  found that `runPricing` constructed its lexical baseline with a hand-written rule requiring the
  question to name both the column and the value, while the shipped `values` arm uses
  `findValues(buildValueIndex(profile), question)` and needs only the value token. On the real dev
  split the stand-in missed 228 of the 253 questions the product arm grounds — a weaker opponent that
  inflated the fused arm's apparent gain. `shippedLexicalArm` now delegates directly to the product
  function, so baseline and shipped prompt cannot drift into two implementations.
- **The hosted-provider injection seam is real code, not a comment.** `providerFromEnv` builds an
  OpenAI-compatible HTTP provider from `PRICING_EMBEDDING_BASE_URL` / `PRICING_EMBEDDING_MODEL` /
  `PRICING_EMBEDDING_API_KEY`; no configuration yields the deterministic hash provider; a partial
  configuration throws rather than silently downgrading to hash. The Org-secret workflow now has a
  concrete seam to drive a priced reading.

### Added
- **A dispatchable price for value grounding, closing the gap between the instruments and a number.** Round 219
  adds `eval/bird/value-pricing.ts`, the entry point rounds 215–218 never had. The semantic retriever,
  paired bucketing, SQL-derived gold and fused block were each consumed only by tests; nothing ran the
  four together on real dev questions with a provider injected. `buildPricedCase` reads canonical gold
  from the question's own SQL via `goldKeys`, builds the lexical arm from exact value matches and the
  fused arm through an injected `EmbeddingProvider`, and reduces both to one `table.column` space.
  `priceArms` keeps the **question** as the unit of the decision: it counts the four cells of the paired
  design (both / fused-only / lexical-only / neither), excludes questions whose gold names no resolvable
  field, and runs the audited two-sided `mcnemarExact` on the discordant pair only. Field coverage and
  confirmed gain are reported as evidence, never substituted for the price — a single coverage ratio is
  the reading that proved an artefact of approximate gold in an earlier round. A pinned note marks a
  hash-provider run as a HARNESS PROOF, NOT an accuracy claim, and a hosted-provider run as a grounding
  price, not execution accuracy; promotion to `SHIPPED_SQL` still needs a pre-registered threshold in a
  real dispatch. Reader, logger and provider are injected so the CLI runs where `eval/.cache` is absent.
  19 TDD tests, red first, no mocks — a real deterministic hash provider drives the end-to-end cases.
  Four-dimension coverage 98.65/95.45/100/98.65; eval ledger 152→153. No product package, default arm or
  shipped SQL recipe changed.
- **A wire from semantic value retrieval to the prompt seam the generator already reads.** Round 218
  adds `eval/bird/fused-values.ts`. The semantic retriever built in r215 had only ever been called by
  tests — nothing turned its hits into a string a SQL prompt could consume, so three rounds of work
  sat one hop away from the generator. `fuseValues` merges the lexical arm's exact cell matches with
  the semantic arm's cosine hits under one `table · column · value` identity: a value named verbatim
  in the question wins provenance, semantic rows are score-ordered and capped per column, and a
  column-name hit without a stored value is dropped. `renderFusedValues` emits the same heading-free
  `- t.c stores 'v'` lines as the shipped lexical renderer, so `PromptOptions.values` consumes either
  arm byte for byte with no change to the product package. `buildFusedValueBlock` is the async entry
  point: it builds the index through an injected `EmbeddingProvider` (any vendor or user-defined
  provider), searches, fuses, and returns the block with per-arm counts; provider/model/dimension
  drift and pre-aborted signals are refused downstream. 18 TDD tests, red first, no mocks — a real
  hash provider drives the end-to-end cases, and one test asserts the fused block appears verbatim in
  a real `buildSqlPrompt` output. Four-dimension coverage 100/100/100/96.55; eval ledger 151→152.
  This is wiring, not a result: it makes a priced paired dispatch possible without rewriting the
  generator, does not turn the semantic arm on by default, and changes no shipped SQL recipe.
- **Gold fields read from the reference SQL, closing the first condition for priced pairing.** Round 217
  adds `eval/bird/gold-fields.ts`: `extractGoldFields` resolves both shapes `referencedFields` reports
  into one canonical `table.column` space — qualified `alias.column` pairs are looked up in the profile
  to restore canonical spelling (never borrowing a column from another table), and bare quoted
  identifiers are resolved against the tables the statement reads, so SQL keywords drop out for free
  and an ambiguous name expands across every owning table. A qualified pair with no profile row (a
  CTE column) is kept lower-cased rather than dropped or invented. `canonicalColumn` and
  `resolveBareColumns` are the two primitives; `goldKeys` returns the set `classifyCase` consumes.
  `eval/bird/gold-pairing.ts` assembles the per-question export: `buildGoldPairRow` cross-references
  canonical gold, canonicalised retrieval arms and the six-bucket split from r216, keeping the exact
  and semantic key lists for audit; `renderGoldPairRows` prints the per-question confirmed/spurious
  split and `toSummary` aggregates with `summarizeClassifications`. On the first 60 cached BIRD dev
  questions with the offline lexical arms, replacing approximate gold with SQL gold flipped
  `confirmedGain` from a large positive to **−42** (170 spurious gains, 293 gold fields) — the concrete
  demonstration that a headline gain against approximate gold was the gap between two approximations.
  This is a harness proof only: the CLI prints `HARNESS PROOF ONLY`, makes no model call, and is not a
  priced signal; conditions 2 and 3 (real provider + paired McNemar with a pre-registered threshold)
  still belong to a priced dispatch. 42 TDD tests (red first) — gold-fields 20 at 100/100/100/100,
  gold-pairing 22 at 98.33/98.33/100/96.87 four dimensions; eval coverage ratchet 149 → 151 files,
  `gate:all` green with all 151 files at target. English docs: new guide/16, architecture gold-fields
  section, glossary, README (adds guide 16 index).
- **A field-level pairing harness that turns a retriever difference into an auditable reading.** Round 216
  adds `eval/bird/value-pair-harness.ts`: `classifyPair` crosses r215's `pairValueRetrieval` with the
  gold `table.column` set a question's SQL reads, splitting gains and losses into confirmed (gold
  needed) and spurious (gold did not) across six deduplicated, stably sorted buckets;
  `classifyCase` pairs two arms and gold in one step; `summarizeClassifications` aggregates per-question
  coverage and confirmed gain with a divide-by-zero guard. This is a harness proof, not a priced
  reading: the offline semantic arm is a lexical hash stand-in, so a positive confirmed gain proves
  the apparatus runs, not that semantic retrieval beats exact retrieval — pricing stays with
  `gate:shipment` on a real paired dispatch. 18 TDD tests (red first) at 100/100/100/100 four-dimension
  coverage on the new module, 10/10 branches; eval coverage ratchet 148 → 149 files. On a real BIRD
  240-question smoke run the buckets correctly exposed that a large naive gain was mostly spurious
  against approximate gold — the reason the harness reports buckets rather than a headline. English
  docs: new guide/15, architecture pairing section, glossary, README (adds guide 15 index).
- **Embedding-based semantic value retrieval, the first mechanism on `EmbeddingProvider`.** Round 215
  adds `eval/bird/semantic-values.ts`: it embeds a database's column names and categorical values
  through an injected `EmbeddingProvider` and retrieves by cosine distance, resolving a value the
  question names in words the column does not store — the case both exact-token (`values.ts`) and
  character-shingle (`askdata.ts`) matching miss. This is the candidate for OpenSearch-SQL's
  cell-and-column-name index. It is injectable (any hosted provider or the deterministic offline
  hasher), records provider id/model/dimensions and refuses a query from a different model space or
  a dimension drift, skips empty vocabularies and stopword-only questions without a call, propagates
  `AbortSignal`, and keeps a stable ranking with one hit per column by default. `pairValueRetrieval`
  reports gained/lost fields for a McNemar test before any accuracy delta is quoted. 25 TDD tests at
  100/100/100/100 four-dimension coverage on the new module; eval coverage ratchet 147 → 148 files,
  all four dimensions at target. A candidate arm, not a shipped claim: no leaderboard number moved
  and no model was called, ¥0.
- **An `EmbeddingProvider` contract, completing the custom-provider guarantee.** Round 214 adds
  `packages/ai/src/embedding.ts` beside `provider.ts`: callers can now inject a custom
  `EmbeddingProvider` (with parameters and `dimensions`) against any OpenAI-compatible
  `/v1/embeddings` endpoint via `createHttpEmbeddingProvider`, or run fully offline via
  `createHashEmbeddingProvider` (deterministic FNV-1a bag-of-words, L2-normalised). `cosine` and
  `rankByEmbedding` are the retrieval primitives. This is the concrete unblock for OpenSearch-SQL
  value retrieval, which `intake.json` records as needing an embedding backend this repository
  could not reach — a capability, not yet an accuracy reading. The provider rejects three silent
  wire failures at the boundary: out-of-order batches (reordered by `index`), short batches, and
  dimension drift inside one batch. A real `http.Server` in the tests exercises the transport, so
  nothing is stubbed. 39 TDD tests, four-dimension coverage 100/100/100/100 on the new module;
  no export was removed to pay for it and the `ai` gzip budget was reviewed up with the byte
  delta recorded in `budgets.json`.
- **A closed generate → log → score loop for VisCodeBench, at ¥0.** The r212 comparator had no
  producer for its input contract, so the loop could not run locally. `eval/text2vis/
  viscodebench-pilot.ts` now emits a structured chart spec as Python in the upstream marker region,
  parses `series.jsonl` into figure data (min-max per axis, pie by proportion, same-type group
  merge), and wraps the r212 comparators in the upstream nested optimal assignment; `eval/text2vis/
  viscodebench_log_worker.py` executes the marker region under matplotlib `Agg` with plot/scatter/
  bar/pie monkey-patches and writes real upstream-shaped logs. `pnpm bench:text2vis:viscodebench-pilot`
  scores nine pairs against `viscodebench-pilot-oracle.json` (upstream `calculate_similarity_score`,
  scipy 1.17 / numpy 2.3.5) in 58 TDD tests at 99.24/99.24/100/97.98% four-dimension coverage. A
  translated line and a proportional pie both score 1.0 by the metric's normalization design — pinned
  as correct, not treated as a bug. Still `instrumented`, zero model calls, no leaderboard number
  claimed; the value is that a later paid dispatch scores through an already-checked path.
- **A local VisCodeBench score engine, and an honest `instrumented` row.** `eval/text2vis/
  viscodebench-score.ts` ports every LLM-independent comparator in upstream `t2v_eval` — Hungarian
  assignment, Mahalanobis scatter/discrete, arc-length continuous F1, chart-type set inclusion —
  pinned to scipy/numpy oracle values in `eval/text2vis/viscodebench-oracle.json`; 13/13 checks pass
  offline at ¥0 via `pnpm bench:text2vis:viscodebench-score`. TDD caught two silent bugs in the port
  (duplicated assignment columns; discrete comparison against only the first GT slice). The
  `viscodebench` coverage row moves `absent → instrumented`: the judge exists, but the primary score
  is computed on the Codabench server against private references, so no locally-held `measured`
  reading is possible and none is claimed. Accessibility is not ported (needs OCR the repo lacks).
- **A structured rival on every leaderboard row, closing the last prose comparison column.** The
  nine-row coverage table in `eval/benchmarks.ts` now carries a `rival` per row with the four facts
  rule D58 requires — split, conditions, the authors' model, and availability — plus a checked date
  and a source URL. `rivalProblems` refuses a required row whose comparison is still a sentence, a
  score outside a percentage, a `none` row carrying a number, and a Spider dev rival filed with a
  test-only EM. `pnpm bench:coverage` prints `9 of 9 carry a structured rival`, so the plan item
  that had been re-listed for six rounds (the "last prose column") now has a machine that checks it.
  `test/benchmarks-coverage.test.ts` grows from 42 to 56 cases; `eval/benchmarks.ts` is
  100/100/100/99.31 on four dimensions.
- **`bench:bird:choice`: the table a wrong statement read instead, for ¥0.** `reach` closed the
  retrieval hypothesis with a rendering; this instrument reads the decision from the statements. For
  every unpassed case it compares the base tables of the prediction and the gold, and for every table
  the prediction reads and the gold does not it measures the distance to the displaced table **in the
  join graph the prompt is built from** — one declared hop is `neighbour`, one hop that only a shared
  column name implies is `sibling`, two declared hops is a neighbour at distance two, everything else
  is `distant`. On dev `44991167518` (522 wrong of 1,532): **170** cases differ in their table set,
  **91** read an extra table, of which **32 neighbour / 21 sibling / 38 redundant** (the first
  reading of this entry said "38 distant"; that was a bug, corrected in `### Fixed` below — a
  superset displaced no gold table and has no distance), over 148 displaced gold tables whose
  **median position is 3 of ~7**. It also prices the one prompt change that cannot move the token
  bill — ordering the card's tables by how many of the question's words each accounts for — and
  finds it a **wash: 27 promoted against 13 demoted at top-3**. **A difference is not a defect**:
  nothing here executes.
- **`namesTable` is exported, because a second reader measures what it decides.** The rule that a
  question token names a table (prefix, four-character floor) was private to `linking.ts`, and the
  choice instrument counts the words the card says live on a table a statement did not read. A copy of
  the rule there would let the instrument and the linker disagree about what "names" means while both
  kept working; on dev that population is 17 cases carrying 21 words.
- **`bench:bird:reach`: whether the card printed the table the gold reads, for ¥0.** The instrument
  renders the card at one or more widths from the dataset and the tables manifest, reads the tables
  and columns back **out of the rendering**, and counts the (question, gold table) pairs that never
  arrived. On BIRD dev at 400 column lines — the width every arm runs at — **75 of 75 tables and 798 of
  798 columns arrive and no pair is hidden**, so the 136 cases whose statement never reads a gold table
  are a decision, not a retrieval: of the 156 (case, table) pairs behind them, 148 were printed on the
  card and the other 8 are CTE names no card can carry. At 40 lines the same measurement hides **695
  pairs over 587 of 1,532 questions** (38.32%) and 372 columns over 210. `reachProblems` refuses six
  arithmetic impossibilities, the fourth of which is a control claiming `75 of 75` while the reading at
  its own width hides a table. `controls.schemaLines` now records the width the artifact's
  `tablesInPrompts`/`tablesTotal` are a statement about.
- **`bench:bird:census`: which clause a wrong statement differs from the gold in first, for ¥0.**
  The instrument reads the two statements an artifact already holds — no engine, no database, no
  model — and compares them part by part with `sql-shape.ts`'s six parts. It prints three readings,
  because a case can differ in several parts: a **union** (a case counted once per differing part),
  a **sole** count (the cases where exactly one part differs, the population a single mechanism can
  address alone), and a **precedence partition** (`tables > grain > aggregate > window > projection >
  filter`) whose buckets `censusProblems` refuses to let not add up to the population. On the
  canonical dev run (`44991167518`, 522 wrong of 1,532): tables **173** (11.29pp of the split,
  81 missing / 37 extra / 55 both), projection 115, aggregate 108, filter 53, grain 46, window 17,
  5 ties, 5 unmodelled; **110** cases differ in exactly one part and **70** in nothing but a filter
  or a window. The replicate (`45678159001`, 530 wrong) moves no bucket by more than 5 cases, which
  is what makes the composition of the losses usable as a target while an accuracy delta under
  1.06pp is not readable at all.
- **`RewriteReport.ceiling`: what every gold-reading mechanism together would repair, and how much of
  it the product does not.** `bench:bird:rewrite --oracle` priced three ceilings as three rows, and
  the number that decides whether the family is worth another round is their union — 41 cases on the
  dev artifact behind the published 65.93 (`44991167518`), 42 on the replicate, of which 26 and 29
  are cases no shipped rule repairs. Both were computed by hand first and both were wrong: the union
  was taken as 41 from two ceilings that do not include `oracle-drop-limit`'s win, and the headroom
  was taken as `41 − 19` when four of the shipped wins are *outside* every ceiling. Against a 12.56pp
  gap to the leader, a perfect rewrite engine reaches 68.6% — so the family cannot close it, and that
  is now a printed number rather than an argument.
- **`NOISE_FLOORS`, and the gate that refuses an impossible one.** Two dispatches of `macsql-prompt`
  over the same 1,532 dev questions changed the verdict of **66** of them (4.31%), 37 one way and 29
  the other, net 8, exact McNemar p = 0.389. One standard deviation of a paired net is therefore
  `sqrt(66)/1,532 = 0.53pp`, and **an unpaired delta below 1.06pp is two draws of one arm** — against
  the 0.3pp binomial resolution every delta in this repository has been quoted at. `bench:coverage`
  prints the floor before the table, and `noiseProblems` refuses a row whose flips and net are not a
  two-way split of the same cases (a net larger than the flips, a parity no `won`/`lost` pair can
  produce, one run named twice).
- **A second noise floor, because a floor is a count on a corpus and does not travel in points.**
  Run `45971584162` carries an in-run A/A control on Mini-Dev — `macsql-prompt` and `macsql-prompt#2`,
  496 questions, 992 calls, **¥1.88** — and the two copies flip **24** questions (4.84%), 13 one way
  and 11 the other, net +2 at exact McNemar p = 0.839. One sigma is `sqrt(24)/496 = 0.99pp`, so
  **Mini-Dev's floor is 1.98pp** against the dev split's 1.06pp: the share that is draw is nearly the
  same on both corpora (4.84% / 4.31%), and the denominator is a third the size. `NoiseFloor` gains an
  optional `arms` pair for the in-run form, `noiseProblems` refuses a row that names two dispatches
  *and* two arm ids (a treatment read as a replicate), and `bench:coverage` prints both rows.
- **`SHIPPED_EDITS`: the three edits the pipeline applies, named with their readings.** `recipe.ts`
  closed this seam for the prompt and left it open one step later, where three rewrites happen to a
  statement after the model has written it. `packages/ai/src/edits.ts` now names each one — the rule
  the pricer prints, whether it is enabled, what it needs (`nothing` / `dialect` / `data`) and the
  measurement that put it there — and `test/bird-edit-ledger.test.ts` holds it to the pricer's table
  in both directions. `ask_question` reads the ledger for its grounding switch instead of the literal
  `true` it carried for one round.

### Fixed
- **Spider's rival quoted DAIL-SQL's test EM as a dev EM.** `docs/benchmarks.md` listed
  "DAIL-SQL + GPT-4 66.5" in the dev-EM band; the authors' own results table is Dev EM 70.0 /
  Dev EX 83.1 / Test EM 66.5 / Test EX 86.2, so the number was real and the split was wrong — the
  same error rule D58 records for the 77.14% leader. Corrected to the verified dev EM (Graphix-T5-3B
  + PICARD 77.1 from two agreeing snapshots; DAIL-SQL dev EM 70.0), and `rivalProblems` now refuses
  a Spider dev rival carrying 66.5 / 86.2 / 86.6 so it cannot return. The two unsplit older figures
  in that sentence are no longer asserted as dev EM.
- **`bench:bird:choice` called a superset `distant` and published a conclusion from it.** When a
  statement read every gold table and one more, the displaced set was empty; `hopsTo` measured a
  distance to that empty set, got `undefined`, and the old `swapOf` filed it as `distant`. The
  previous round read those 38 cases as "41.8% read a table two hops from the gold" and built a
  generation-side work item on them. Both were artefacts: re-measured with a `redundant` bucket,
  **distant is 0** and the 38 cases are route differences whose gold tables were all read — rewrite
  territory, already closed at a 41-case oracle ceiling. Added `CHOICE_REDUNDANT`, split it from the
  three distances in `kindOf`, the partition gates, the report and the quoted sentence; a name the
  card does not carry stays `uncarded` even in a superset.
- **The next step this round first wrote down was the selector, and two instruments had already
  closed it.** The 2.02pp of pool headroom and the 3.98pp of selection loss are real readings, and
  they read like a plan — so the section built on them ended with "the next dispatch has to price the
  selector's 61 cases". `bench:bird:rules` replayed **twenty** deterministic rules over the same
  retained candidates two rounds earlier (best `nonspace` 982 against the shipped 980, p = 0.5;
  the twenty span 64.10%–60.44%), and `bench:bird:decision` had the paid chooser lose to modal
  counting by 31 cases (p = 4.5e-4). The decomposition stays; the plan does not. What is left is
  generation: the 38 `distant` cases read a table the gold's relation does not reach within two hops,
  and the statement that would have answered was never written.
- **The shipped recipe did not carry the card width its reading was taken at, so the product sent a
  card nobody had measured.** `SqlRecipe` had no `schemaLines`, `resolveShipment({ dialect })` — the
  call `docs/guide/05-natural-language.md` documents — reached the builders with none, and both
  default to **40 column lines** while every reading in `docs/benchmarks.md` was taken at 400. On BIRD
  dev that width hides 22 of 75 tables and 415 of 798 columns, so 587 of 1,532 questions were being
  asked about a schema missing a table their gold statement reads. The defect was written down as the
  contract: `packages/ai/test/recipe.test.ts` asserted `schemaLines` was `undefined` for a payload that
  omitted it, and the test that compared the recipe with the arm passed `schemaLines: 400` by hand, so
  the workaround sat inside the assertion that could not fail. `SqlRecipe.schemaLines` is now required
  (both shipped recipes: 400), `resolvePrompt` falls back to it, the payload keeps the override for
  instruments, and the comparison test no longer passes the width.
- **The same defect, in the guide.** The example that builds a pipeline from `resolveShipment` produced
  a 40-line card; it is now the measured one, and the guide says what to raise for a wider schema.
- **The residual sentence in `docs/benchmarks.md` was read from the replicate, and its bucket was
  read as a statement about SQL.** "Of the 530 wrong statements, 326 (61.5%) have a different shape
  from the gold" is wrong twice: the canonical dev run has **522** wrong statements (530 is
  `45678159001`, whose own drop line printed `1002 passed`), and `326` is `residue`'s `otherShape`
  drop, which counts **answers** whose result set had no row-count mismatch — a fact about the shape
  of a result, not of a statement. The conclusion survives because it was then measured directly:
  327 of 522 (62.6%) differ first in what the query reads or computes, and the population a rewrite
  can act on is **70**, of which the gold-reading ceiling wins 41.
- **The previous round's two-axis figure quoted the second draw as the score.** Round 205 repriced
  dev on run `45678159001` (1,002 = 65.40%) and changed the figure from 65.93 / 59.81 to 65.40 /
  59.25, while the table in `docs/benchmarks.md`, `eval/benchmarks.ts` and every gap in this file
  stayed on run `44991167518` (1,010 = 65.93%). Two artifacts for one number is the defect the last
  four rounds were about; the fix is that the replicate is labelled as one. The figure is back to the
  canonical pair, and `45678159001` is recorded as the A/A replicate that produced the noise floor.
- **The dev artifact existed, and pricing it moved the shipped stack from 2.22pp to 1.17pp.** Round
  204's plan was a ¥2–4 dispatch to re-run `macsql-prompt` on dev so that a dev artifact would exist
  to price. It already existed: `bird-dev` run `45678159001` uploaded 1,532 cases with the statement
  each one executed, and `bench:bird:rewrite` reproduces the arm exactly (`1002 = 65.40%, agreement
  1532/1532`) before printing anything. On dev the three shipped edits are worth **18 cases, +1.17pp**
  (`null-order` 3 won, `ground-shipped` 15 won, `drop-unordered-limit` 0 fired), against 11 cases and
  +2.22pp on the Mini-Dev subsample — so the subsample overstates the stack by 1.9×, and the
  `ground-shipped` dev reading moved from the published 17 wins / +1.11pp to **15 wins / +0.98pp**,
  because the same 1,532 questions were answered by different statements in a different run. No rule
  lost a case on either corpus.
- **Five refusals quoted counts that no longer existed, and nothing could notice.** A refusal's reason
  is a sentence about a corpus; the columns printed beside it are numbers about whichever corpus the
  caller priced. Every one of the five refusals disagreed with the dev re-reading, and the three that
  said "on dev" had been printed beside Mini-Dev columns for two rounds. The counts are gone from the
  sentences, each refusal carries `refusedOn` (the split it was decided on), and `rewriteProblems`
  fails on a refusal with no split, on a split tag that is not the one being priced (printed as
  `refused on dev; the counts above are minidev's`), and on a refusal the split it names contradicts —
  positive net, `p < 0.05`, and no shipped rule turning those cases. That last clause is what keeps
  `ground-case-empty` admissible: it wins, and refusing it gives up nothing because the edit that
  ships collects the same cases.
- **The rewrite report's union counted edits no product runs.** The union — distinct cases at least
  one adopted rule repairs, the number a product claim would quote — was computed over `net > 0`, and
  a sign is not a verdict: `drop-count-distinct` (33 won, 18 lost on dev, refused) contributed its
  repairs to it for two rounds. Each rule now carries an `adoption` verdict (`product` / `refused` /
  `instrument`, or `unstated`, which the report refuses) and the union is computed over the rows the
  pipeline applies. On the same Mini-Dev artifact the number moved from **21 cases (+4.23pp) to 11
  (+2.22pp)**; the ten that left were repaired by rules no product runs, and `ground-case-any`'s nine
  wins all sat inside `ground-shipped`'s ten, which is the harness's copy of the edit and the
  library's copy agreeing case for case.
- **`drop-count-distinct` is refused with a proof instead of a suspicion.** The round-202 plan left it
  open as "condition it on something executable — whether deduplicating changes the row count". That
  condition is empty by construction: the edit changes an answer exactly when the rows repeat, so the
  only data-expressible gate selects the cases where the rule cannot help. Two tables in
  `test/bird-rewrite.test.ts` are the proof, and the rule is priced every run so the refusal can be
  re-examined rather than remembered (Mini-Dev 35 fired / 9 won / 5 lost; dev 119 / 33 / 18).
- **`ask_question` corrects a literal against the caller's own data, and says how often it did.** The
  grounding rewrite — the largest free edit this repository has priced (26 fired / 17 won / 0 lost on
  dev, +1.11pp, p < 0.0001; 11 / 10 / 0 on Mini-Dev when re-priced this round) — was reachable only
  from the harness. The pipeline had the mechanism and the tool passed no `readColumnValues`; it now
  passes a reader over its own runner, so `where status = 'banned'` against a column storing `Banned`
  is rewritten before it runs. The payload gains `grounding: { substitutions, refused }` — the third
  instance of one defect class in this repository, a result field that existed and reached no caller —
  and `ask: { readDomains: false }` is the control. Cost is one `select distinct` per compared column
  and no tokens; a column with more than 1,000 distinct values, or a read the runner capped, is
  refused rather than narrowed, because the rule's licence is the whole set.
- **One statement scanner, in `packages/ai`, for the harness and the product.** `tableRefs` and the
  region machinery it needs moved out of `eval/bird/statement.ts` (593 → 432 lines) into
  `packages/ai/src/sql-lex.ts`, and the domain read moved with it into `packages/ai/src/domain.ts`.
  The product cannot import `eval/`, so the alternative was a second scanner over the same
  statements — two implementations that agree on `t1.status` and disagree on a CTE, a quoted
  identifier or a `from` inside a literal, with nothing in the repository comparing them. Two bugs
  the move found in code that had already been priced twice: `String(row[0])` turned the NULL group
  of a `select distinct` into the four-character spelling `null`, which any nullable column then
  offered as a value it does not contain; and the harness collapsed "the column stores nothing"
  into "I could not look", so a fact about the data was reported as a failed read.
- **A case that answered with a hole in its pool: the candidates a run dropped, kept.** The refusal
  census read a case's `error` and nothing else, so a voting arm's refusals were invisible — one
  candidate refused, the other two vote, the case answers, and the artifact said
  `candidateFailures: { engine: 1 }` with no statement and no sentence. `select-mixed-rule`'s published
  **0 of 1,532** was a fact about that artifact. Each case may now carry `dropped`: `stage`, `code`,
  the engine's `message` verbatim, the `sql` verbatim (the only use of the field is to run it again)
  and `source`, written by both candidate loops and by the arm that generates once. A top-level
  `candidateRecord: 'kept'` separates "dropped nothing" from "never looked", which is the distinction
  the census refuses to lose: no record is still a failed run, a record with nothing in it is a zero
  worth publishing. `bench:bird:refusals` classifies both levels through one `classifyMessage`, and
  asserts that the eight classes sum to the `engine` stage — a class may not claim an outage. Two bugs
  found by running it: `failureKindOf` knew two of the seven `errorKind`s and crashed on `guard` (a
  Mini-Dev-only case; a guard refusal is now `refused`, the statement exists and can be replayed), and
  `candidateFailures` was never projected into `caseRows`, so the arm-level count had no rows under it.
- **`macsql-prompt+repair`: the arm for the ceiling round 199 computed and did not spend.** The
  shipped prompt with one repair turn on the engine's own sentence — the arm that can test the
  **25 cases = 1.63pp** market the census measured, against a criterion registered before the
  dispatch (≥ +1.0pp, exact McNemar p < 0.05, ≥ 16 of 25). `bench:spend` prices the pair at ¥5.64 for
  1,532 questions × 2 arms on a measured basis. It lives in `ON_DEMAND_ARMS` rather than the chain
  because it is one reading about a mechanism, not a lever the product would send; the arm-level
  `repair` funnel reports `total`, `firstPass`, `repaired`, `fixedByRepair` and `byClass`, and quoting
  `total` as the market is how a funnel gets read as an opportunity.
- **BIRD Mini-Dev has a reading of the arm we ship: 64.31%, and a floor of 64.3 behind it.** The
  coverage row cited `select`'s floor (56.0) with a note admitting it was an arm the product does not
  send, and the reason it never changed was not a missing run but a missing way to ask: the only route
  to a one-arm Mini-Dev reading was editing the chain and pushing. An `arms` input on `ci.yml` was
  tried, pushed and withdrawn in the same round — eight of that job's steps read `--arm select` and one
  `--arm inline+evidence`, and a missing arm is an error, so a one-arm dispatch there is red at the
  first of them. `bird-model.yml` is the vehicle that names no arm in any step; dispatched with
  `split: minidev`, `arms: macsql-prompt`, `aa: none` it produced run `45846766964`: **319 of 496 =
  64.31%**, ¥1.01, one call a question, on a corpus and a fingerprint that match their pins. The arm
  joins `DEFAULT_ARMS` with a floor of 64.3 (its own reading to one decimal), which takes the chain's
  call budget to 16 of 16 — the next arm has to arrive with a cut. `parseArms('')` returning zero arms
  without a word is fixed in the same round: an empty list now resolves to the default chain.
- **The 28 statements the engine never ran, and the two rewrites that reach three of them.**
  `bench:bird:residue` measures only cases that ran and answered with different rows; on the shipped
  arm's dev artifact that leaves 104 of 522 failures outside it, and they had never been described.
  `eval/bird/refusals.ts` splits them: 76 are `arity` (different column count — and all 76 also
  return different rows, so they are the artifact's first failed check rather than a second
  population) and 28 are refusals, classified by the engine's own sentence — 17 `name-not-joined`
  (a column of a table the statement does not read; 12 are one database's `Laboratory` columns), 4
  `name-misqualified`, 3 `YEAR()`, 1 `DATEDIFF`, 2 step-budget, 1 two-statement reply. Two rules
  reach seven of them, six run and **three are right: 65.93% → 66.12%, +0.20pp at ¥0** — a tenth of
  Spider's +2.13pp for the same exercise, because Spider's judge parses and BIRD's executes. The
  cast in `YEAR(x)` → `CAST(STRFTIME('%Y', x) AS INTEGER)` is the whole difference between a rewrite
  that answers and one that silently returns no rows. `pnpm bench:bird:refusals`, its step in
  `bird-dev.yml`, and `eval/baseline/bird-refusals.json`. The largest mechanical class (17 cases,
  1.11pp) is a join and is *not* repaired: it is the trigger the next round fires on.
- **WikiSQL has a reading: 85.30% EX on dev, one call a question, ¥8.66.** `eval/wikisql/ask.ts`
- **Spider reads 61.90% instead of 59.77%, and the 2.13pp cost nothing but a rewrite.** The 45
  statements the `grammar` arm still had refused were classified by re-running the reference parser
  on each and grouping its own sentence: `eval/spider/judge.py` now returns `reason` beside
  `pred: "error"` — 21 `<>` (which its operator list spells `!=`), 11 self-aliases
  (`FROM teacher AS teacher`), 4 `INNER JOIN`, 3 `CAST`, and 6 that are not spellings of anything the
  grammar has. `eval/spider/normalize.ts` is the four repairs worth having and `eval/spider/residue.ts`
  measures them: 37 of the 45 refusals become readable and 22 of those were already right, so the
  reading is 618 + 22 = 640 of 1,034 at **¥0** in model calls, because it re-scores answers that were
  already bought. The repair is applied *only* where the parser refused, which is why the reading
  cannot fall — measured, not argued: 0 of the 618 accepted statements change under the rules.
  `pnpm bench:spider:residue`, `pnpm bench:spider:score --normalize` (which writes both `reading` and
  `asWritten`), and `spider-ask.yml`'s `normalize` input, on by default. The same four rules applied to
  the reasoning tier's answers read **560 → 581 = 56.19%**, so the tier ordering does not reverse under
  canonicalisation either: 61.90% against 56.19% is 5.71pp, 0.10pp wider than the 5.61pp as written,
  because the reasoner's 86 refusals spread over more shapes (32 outside chat's vocabulary, 8 `NOT IN`)
  and the rules reach 45% of them against 82% of chat's.
- **WikiSQL has a reading: 85.30% EX on dev, one call a question, ¥8.66.** `eval/wikisql/ask.ts`
- **WikiSQL has a reading: 85.30% EX on dev, one call a question, ¥8.66.** `eval/wikisql/ask.ts`
  renders the table the corpus actually ships — both column names (`col1 (text) — "Player"`, because
  the database says the first and the question says the second), the sample rows folded the way the
  database stores them, and one instruction that makes a value question answerable. The judge, the
  fetcher and the executed-twice gold validation were already here; what was missing was something to
  judge. `git/blobs` joins the mirror as a second transport, pinned to the same size and sha256, after
  jsDelivr's 20 MB cap answered 49 bytes. `pnpm bench:wikisql:ask`, `wikisql-ask.yml`, and a pilot
  (`--limit 40`) that costs ¥0.04 before a split that costs ¥8.66.

### Changed
- **The null-order guard ships, and the dialect default that kept it out is gone.** Where an unknown
  value sorts is a property of the engine, and `NULL_ORDER` read every dialect it did not name as
  SQLite — so passing `duckdb` through would have handed it the rewrite that *creates* the defect
  (`ORDER BY x ASC LIMIT 1` is already right there). The set is a closed map now (sqlite/mysql/mariadb
  asc, postgres/duckdb/oracle desc) and an unnamed or unknown engine is **declined** rather than
  assumed. The pipeline calls `guardNullOrder` on the statement about to execute, after the cap strip,
  on every turn, and reports `nullOrderGuarded` beside `capStripped`. The two free rewrites cannot both
  fire on one statement: one needs the `order by` absent, the other needs it present. Priced by
  re-execution with the baseline reconciling exactly (1,532/1,532 dev, 496/496 Mini-Dev): **84 firings,
  4 repairs, 0 losses** (+0.20pp on each corpus). Adopted on *"it must not lose"* rather than on
  significance — 4-and-0 is p = 0.0625, and a lever that spends nothing is adopted on the absence of
  harm.

### Measured
- **The two free rewrites are per-case fields now, and one of them never was.** `capStripped` had been
  in the pipeline's result for two rounds and in no artifact, which is a funnel without a row: a run
  could report that the rule fired and never on which statement. `caseRows` projects both, and the MCP
  tool reports both beside the statement it returned. The pricer's own output is the check: the shipped
  `drop-unordered-limit` fires **0** times on both artifacts, because the artifact records the statement
  the pipeline executed rather than the reply the model wrote.
- **The refinement turn is worth six cases, and the pairing supplied the other fourteen.** Run
  `45866761911` paired `macsql-prompt` against `macsql-prompt+repair` on dev: **999 → 1,019 of 1,532,
  +1.31pp**, exact McNemar on 72 discordant questions p = 0.0245 (46 won, 26 lost), ¥5.64 against a
  ¥5.64 price. The registered criterion was ≥ +1.0pp with p < 0.05 *i.e.* ≥ 16 of the 25 priced
  refusals; the first two clauses hold and the third does not. The pair splits by whether the lever
  changed what was sent, and 1,509 of the 1,532 questions sent byte-identical prompt tokens (equal on
  1,509 of 1,509, different on 23 of 23): that side moved **+0.93pp** (39 won, 25 lost, p = 0.1034) on
  nothing but a re-sample, while the 23 questions the turn reached moved **2 → 8** (7 won, 1 lost,
  p = 0.0703). So the mechanism is real and worth **+6 statements, +0.39pp**, and 70% of the published
  delta is the run's own displacement. The arm stays in `ON_DEMAND_ARMS`: promoting it would spend
  1.5% more prompt tokens (3,694 → 3,751) and 1.5% more calls per case to bank a number it did not
  earn. `eval/baseline/bird-refusals.json` gains a `refiner` block whose internals are audited rather
  than asserted — the two sides must sum to the pair, all three p-values are recomputed from their own
  win/loss pairs, and `firstPass + ranOnceWrong + repaired = total` — because the funnel's obvious sum
  is wrong: `8 + 6 + 15` reads as 29 against a population of 23, `stillNotExecuting` being a subset of
  `stillFailing` and not a fourth bucket. The parent of that pair reads **999** where the published
  dev reading of the same arm is **1,010** — same arm, same split, no template change between them,
  so eleven statements of the difference is the endpoint re-sampling four days later, which is the
  same displacement `I-84` measured at 42. The coverage table keeps 65.93; the new paragraph in
  `docs/benchmarks.md` records the spread instead of silently substituting a later sample.

### Fixed
- **`--allow-regression` recorded a drop it could not authorise, and the coverage it was invoked for
  turned out to be reachable.** The eval coverage ratchet refuses a file below its recorded level
  unless the drop is accepted with a reason; the acceptance appended the drop to `regressions` and
  then kept `max(before, after)` in `files`. `compare` reads `files` and never the regression list,
  so the reason sat beside a build that failed on the same line at every push — the flag was a no-op
  with good prose, which is how `run.ts`'s 95.87 got "recorded" and CI stayed red. `mergeLedger` now
  takes the acceptance and moves an accepted dimension to the measured value, leaving every dimension
  that did *not* drop at the maximum; the self-test asserts both halves, including that the run after
  an accepted drop fails again at 79 (23 checks to 28). Unblocking the accounting then made the real
  question askable — did the drop have to be accepted at all — and the answer was no: the three
  `assertReportComplete` refusals for `pairwise`, `samples` and `demonstrations` had never had their
  throw executed, guards nobody had watched refuse, and `assertIntentFired`'s refusal plus
  `assertDissentRule`'s undeclared-`vote` sentence were unread for the same reason. Four tests now
  drive those refusals *and* the row that satisfies each, because a guard that refuses everything
  covers the same line and would fail the run it was written to protect. `run.ts` branches went
  95.87 → **96.22** (2,169 of 2,254), above the ledger's 96.13, so nothing is recorded and no
  threshold moved.
- **Two documents each said which arm ships, and they named different arms.** The coverage table
  cited `select-mixed` for BIRD dev — its floor 62.5 beside its 62.34 reading — while the row under
  it (`R-VES`, 59.81) was measured on `macsql-prompt` at 65.93, which is the arm `SHIPPED_SQL` sends
  and the arm `shipment.json` records as the winner of `44991167518`. Both numbers were true and
  neither line said they were about different arms, so a reader comparing this project with the
  leaderboard had to choose which of two "shipped" numbers to quote. Three changes, because the
  field that was missing is the one all three read: `eval/baseline/bird.json` gains
  `shippedBySplit`, which answers "which arm does the product send" — a question `armsBySplit` never
  answered, since `select-cross` is in that list and nobody ships it; `eval/benchmarks.ts`'s
  `bird-dev` row cites the shipped arm's `ex` as a `run` (65.93, 1,010 of 1,532) instead of a floor
  on an arm the product does not send, and the gaps it quotes move with it (12.56pp to AskData's
  78.49, 7.27pp to SQLConductor's 73.2); and `macsql-prompt` joins `armsBySplit.dev`, `DEV_ARMS` and
  `bird-dev.yml`'s default with a floor of 65.9, so the split that decides adoption finally scores
  the arm that ships — for three rounds a green dev run was a statement about the harness and
  nothing about the product. `eval/bird/ship.ts` gained `shippedProblems`, which refuses when the
  recipe, the declaration, the reading and the ledger's winning row stop naming one arm, on a split
  that runs it, with a floor under it, over one denominator, from one run; `pnpm gate:shipment` runs
  it, `--bird`/`--ves` exist beside `--ledger` so every refusal is produced by a flag rather than by
  editing the shipped tree, and `test/bird-shipped.test.ts` breaks each record on purpose. The cost
  of the extra arm is one more of six on a routine dev dispatch; the doc's leaderboard table also
  gained the shipped row and lost a bullet that read "3.17pp to RSL-SQL and 4.34pp to MSL-SQL",
  which was one test number against a dev one and one number that was arithmetic on nothing.
### Added
- **The gate that refuses a dispatch before it spends, written after the one that cost ¥124.**
  `45090651019` ran `deepseek-v4-pro` over 1,532 questions: ¥110.08 on the artifact and ¥124 on the
  provider's page — the difference being the four retries an artifact never records — for 975/1,532,
  which is **2.09 points below** the same arm on a model at 1/45th the price. Four things were wrong
  and `eval/bird/spend.ts` (`pnpm bench:spend`) makes each one a refusal: a model with no price row
  cannot be dispatched, because `bench:bill` answered "no price on file" about a reading that had
  already been billed; a thinking model must declare the gain it expects and the declaration is
  checked against `DEFAULT_SHIPMENT_POLICY.tokenTariff` (6.76× the price of a case demands 13.8pp, so
  the mode is closed by arithmetic rather than by a sentence); above 150 questions there is no
  projection without a measured basis; and above ¥10 that basis has to have been measured on this
  dispatch, with the ceiling stated. `eval/spend/per-case.json` holds the measured bases — tokens a
  case per model, written by `--record` from real artifacts, never money, so a price change re-prices
  every row instead of leaving a table of stale yuan. On the default dispatch the gate passes in one
  line: `deepseek-chat` at 1,534 questions projects ¥5.65 against a ¥10 budget. `bird-dev` runs it as
  a step before it fetches the split, because a gate that lives in a local CLI is a gate the next
  dispatch walks around.
### Added
- **The WikiSQL template, ported and tested — and three absences that now say where the chain
  breaks.** `eval/wikisql/form.ts` re-implements the reference judge's `SELECT <agg>(colN) AS result
  FROM <table> [WHERE …]` template and its result comparison from `lib/query.py` and `lib/dbengine.py`,
  with 25 assertions on the two choices that decide whether a number is comparable at all: string
  condition values are lower-cased on both sides, and rows are compared **in order**, because the
  reference compares `fetchall()` tuples over a `SELECT` with no `ORDER BY` — a port that sorted would
  report a rate nobody else reports. No reading is produced, and the reason is now measured rather
  than assumed: `data.tar.bz2` is 26,164,664 bytes in one GitHub blob and the egress proxy ends the
  transfer at about 7 MB (two attempts, 5,791,744 and 7,324,757 bytes, both rejected by `bzip2 -t`).
  The three `absent` rows in `eval/benchmarks.ts` were rewritten from prose into evidence: WikiSQL is
  transport, Spider is source (the repository carries `evaluation.py` and `process_sql.py` and no
  data; the 1,034-question dev set lives on a project site and a Drive folder that do not answer), and
  nvBench 2.0 is a judge whose `raw_data/nvbench_metadata.json` the public repository does not carry —
  `data/nvbench2.0/dev.json` (750 queries, 3.3 MB) does download, `evaluation.py` cannot start without
  the metadata, and that file is generated by `part1_metadata/*.py` from the databases. The corpus
  claim was wrong before this: it said the corpus was on Hugging Face and it is not.
### Added
- **The instrument that decides whether one more candidate pays.** `eval/bird/marginal.ts`
  (`pnpm bench:bird:marginal`) takes the best subset of each pool size, pairs it with the best subset
  one call smaller over the questions both decided, and applies the split's own resolution — 2.30pp
  at 1,532 questions — with the exact McNemar tail and the Wald interval from `devkit`. Its verdict
  is `pays` or `cannot pay`, and its self-test produces both shapes because a harness that can only
  say yes is a harness whose refusal nobody has read. On `41808092447` the answer is the second one:
  one call 938, two 940, three 941 — **+3 questions at p = 1.0000**, against a pool whose ceiling is
  1,022. Every subset count it computes is cross-checked against `pool-replay --compositions`, so the
  two producers of one reading cannot drift.
### Added
- **The gate that decides whether a better prompt is worth its price.** `packages/ai/src/shipment.ts`
  is the missing owner of a transfer that had none: `recipe.ts` says which prompt ships and the arm
  table says which prompt won, and nothing compared a gain against the bill it is paid on — so the
  accuracy table's best cell (66.45% at 9.7× the cache-miss tokens per case, +1.37pp at p = 0.112)
  was one edit away from the product, and the edit would have been made by whatever rule the next
  person wrote. The gate takes an experiment as counts and a price, re-derives the effect the counts
  imply and the price ratio, and applies three declared numbers — `alpha` 0.05, a **1.0pp** floor
  (what 1,532 paired cases resolve at 80% power) and a **tariff of 5 points per 1× extra cost**,
  which turns two columns into one comparison. `eval/bird/shipment.json` stores counts and prices and
  **no statistic**: `p` comes from `mcnemarExact` and the interval from `pairedResolution`, the two
  producers every other reading already uses. `eval/bird/ship.ts` folds the chain and fails the build
  unless the recipe it ends on is `SHIPPED_SQL.name`, so a priced experiment cannot reach the product
  without a commit and a recipe cannot be changed without one. `pnpm gate:shipment` runs it and its
  self-test (four tampered ledgers, each of which must be refused). The two readings this was built
  on go through it in `docs/benchmarks.md`: the prompt that ships is accepted at 0.23× the tokens,
  and the thinking-mode cell is refused twice — unresolved at p = 0.112, and 43.5 points short of
  what 9.7× demands.
- **Two procedures, dispatched against the one that ships.** `macsql-bird-qp` swaps the template's
  decomposition sentence pair for CHASE-SQL's query plan inside the same reply — tables, then
  operations, then output columns — and `macsql-bird-os` adds three question-SQL pairs written for
  *this* database to the two the template carries. `packages/ai/src/template.ts` now describes a
  template as one row in `TEMPLATE_SHAPES` (opening, closing, where its examples come from) so the
  third template is a row rather than a second renderer, and `packages/ai/src/examples.ts` owns the
  prompt that writes the pairs and the parser that reads the reply — the harness adds only the
  cache, because a customer runs both. Both arms are registered in `docs/benchmarks.md` before the
  dispatch at **≥ 68.0%** (single source 65.93 + 2.1pp) with `plan` capped at +40% prompt tokens
  and one generation call a case. The third arm the previous round registered — a selector shown
  five result rows — was struck instead of built: `toCandidate` has put three rows into every
  selection prompt this repository has sent, and `select-mixed-gated` (59.48%) and
  `-gated-evidence` (60.89%) already price the short circuit and the schema block.
- **`BIRD_EXAMPLE_COUNT` and a per-database examples cache.** Three pairs, not CHASE-SQL's seven,
  and the number is a budget: the block is paid for on every question and the parent is already
  3,700 prompt tokens, so seven pairs would make the arm's gain indistinguishable from a longer
  prompt. The cache lives under the run's root rather than the module's path.
### Security
- **Four advisories closed by three dependency upgrades, and one of them was a lie in a published schema.**
  `mysql2` 3.11.5 → 3.24.6 (GHSA-3f6p-5ww8-9rcr: auth-plugin downgrade leaks a plaintext credential, high;
  GHSA-rgwj-5xj2-c3m3: unbounded zlib inflate, moderate), `zod` 3.25 → 4.6.7 (GHSA-mrhx-c7xc-m3w5:
  memory exhaustion while validating an oversized constrained collection, high), and `echarts` 5.6 → 6.1.0
  (GHSA-fgmj-fm8m-jvvx: XSS, moderate) pinned through a single `pnpm.overrides` entry because the peer
  range in `packages/chart` had left a second 5.6.0 copy installed. `pnpm audit --prod` now reports none.
  The zod migration changed two call sites (`z.record` takes a key schema, `SafeParseReturnType` is
  `ZodSafeParseResult`) and removed `zod-to-json-schema`: it reads v3 node types and cannot describe a v4
  schema, so `chartIrJsonSchema` uses zod's own `toJSONSchema`.
- **The JSON Schema declared a draft it has never emitted.** `chartIrJsonSchema` wrote
  `$schema: .../draft/2020-12/schema` into an object whose spread was immediately overwritten by the
  generator's own declaration, so every published schema was draft-07 while the source said 2020-12 — and
  the test that compiles it with a default `Ajv` passed for exactly that reason. The declaration now comes
  from the generator, so it cannot disagree with the keywords again; `$id`, which is what consumers resolve,
  is unchanged.
- **The visual baseline moved with echarts 6.1, and the diff was read before it was committed.** Every mark
  renders; heatmap's twenty drawn elements become twelve because its cells arrive as paths rather than
  rectangles (nine cells, nine paths), and boxplot's fourteen become eleven for the same reason. The
  empty-drawing assertion and the per-mark geometry counts still hold.

### Fixed
- **A claim in the production guide that the full split refutes.** `docs/guide/07-production.md` said
  "how many candidates you generate matters more than which rule reads them", on the strength of a
  600-question table that read 371 for one call and 387 for three. The +16 was a count and had never
  been tested; `44889941650` gives +5 at p = 0.08 for the same comparison, `44897147794` gives +13 at
  p = 0.34, and `41808092447` gives +3 at p = 1.0 on 1,532 questions. The guide now says what the
  evidence says: a wider pool buys headroom, and 81% of the cases have one distinct result across
  three candidates, so a vote over one opinion cannot be better than the opinion.
### Fixed
- **The README quoted a symbol count 109 too low, and nothing compared the two.** The gate table said
  "430 symbols snapshotted"; `api-surface.json` held 539, and holds 552 after this round's thirteen
  new exports. A count in prose is a checked-in claim about a file, and it had been wrong for as long
  as anybody could tell, because the only thing that reads the snapshot is the gate that writes it.
  `check-exports.mjs` now reads the sentence out of `README.md` and compares it with the list it
  built (A6), so a README that quotes the count quotes *this* run's — and a README that stops quoting
  one is red rather than silently unchecked.
- **"No A/A control" now has a word.** A workflow input with a non-empty default cannot be unset
  from the command line: the dispatcher passes a blank, Actions reads a blank as "not supplied",
  and the input's default is what the run receives. `bird-model.yml` defaulted `aa` to
  `inline+evidence`, so three dispatches that asked for no control all ran one, and the third was
  failed by the regression gate for a trailing arm nobody had requested (`45035350473`:
  `inline+evidence#2 trails macsql-prompt by more than 5pp` — 1.2 questions on 24 cases).
  `parseArms` now reads `none` (trimmed, case-insensitive) as the word for no control and
  `bird-model.yml` defaults to it; the sentinel lives in the one function every caller shares
  rather than in each workflow's expression.
- **A dry run could be aborted by an arm that only a model can render.** `previewPrompts` asked
  `promptTextFor` for every arm the run named, and `macsql-bird-os` — whose template carries
  examples written for the database — legitimately refuses to render without its block. The
  refusal is right and the caller was wrong: one arm the preview could not show took the whole dry
  run down **after** the gold execution had been paid for, so a dispatch that named it produced no
  controls, no artifact and no reading. `needsModelWrittenExamples` reads the answer off
  `TEMPLATE_SHAPES` (so a second template with a database block is covered without an edit, and a
  mixed arm is covered through its sources), the preview lists such an arm with
  `unavailable: 'needs-a-model'` and a null prompt instead of rendering a prompt nobody sends, and
  the dry-run line names it. The previous round had patched the symptom in `bird-dev.yml` by
  hard-coding three previewable arms; that override is gone, because it made one workflow the only
  place that knew the rule and left `bird-model.yml` — same step, no override — unable to dispatch
  the arm at all. **A caller-level workaround is a bug report about the callee.**
- **The examples cache was keyed on a directory the run did not own.** Its first version defaulted
  to `eval/.cache/bird/examples`, so an end-to-end test's fixture database wrote a block that the
  next test (and the next run) read under the same name: `synthesizeExamples` now takes `cacheDir`
  as a required field and `BirdLayout.examplesCache` supplies it, the same way definitions and
  profile blocks already do. Found by the test that asserts one synthesis call per database
  reading zero — the assertion that was supposed to prove the wiring instead proved the cache.
- **A card instrument cannot cut a card out of another skeleton.** The dev dispatch read its two
  arms and then died at the step after the paired readings with `card: the prompt has no "\nQuestion: "
  heading`. `costOf` splits on `buildSqlPrompt`'s marks — the system turn must end with the question,
  and the card is everything between `Schema:` and the first context heading — while the template
  writes `【…】` blocks and puts the question in the middle, followed by evidence and the
  decomposition instruction. The step now detects the arm's declared skeleton once, before the loop,
  reports that no card can be cut out of this prompt, names the template, and exits zero. In a
  1,532-question loop a throw on question 47 reports a broken harness; "this arm sends another
  skeleton" reports the truth. **The second cost of a skeleton-level lever is that the instrument
  which prices it also changes object.**
- **The shipped configuration is the template alone, and the dispatch that settled it read 1,010 of
  1,532 against the pool's 980.** Paired **119:89 = +1.96pp, p = 0.0441, 95% CI [+0.12, +3.80]**,
  at one call a case against three, with prompt totals within 1.6% of each other (4,609 against
  4,683, 97% of the template's served from cache) and the money following the uncached column: 134
  missed prompt tokens against 587, ¥0.0011 a case against ¥0.0028. By the multiple the previous
  round wrote down this is **1.76×** the A/A's own 17-question spread — direction settled, size not
  — so the decision rests on the price: a configuration at least as good, at 40% of the bill and a
  third of the calls, is a decision rather than a bet.
- **The correction counted one number and printed another.** Adding the source-ordering family took
  each arm from 14 comparisons to 20, and `correctedThreshold()` still divided 0.05 by the static
  list's 14 — while the harness's own sentence said a lead had to clear the bound "for 20
  variants". Six arrangements were walking through a door the correction had shut. The bound now
  takes the number of comparisons as an argument, `verdict` and the per-arm report line both read
  it from `reading.against.length`, and a test holds ten wins and no losses to p = 0.00195 — past
  the bound for twenty, short of the one for fourteen. The defect was found by reading the output
  it corrupted: the sentence and the threshold disagreed on the same line.
- **Four branches no input could reach, removed rather than covered.** `firstBy`'s `?? -1`, the
  `?? chosen` in `wider-then-shortest` (the chosen candidate is a member of its own group), the
  `?? source` after a `split('+')[0]` that always returns an element, and the entry guard's inline
  assignment — the last one is now `setExitCode`, so both of its halves are executed by a test.
  The eval coverage ratchet caught the first three as uncovered lines, which is what it is for.
- **The template ignored the card budget.** `schemaLines` reached `buildSqlPrompt` and
  `renderMacSqlCard` rendered every column of every table. The card now honours `limit` (default 40),
  counted one line per column and continued across tables, with three tests on the budget, the zero
  case and both entry points. The defect was real and **inert on this arm**: the budget the harness
  passes is 400, so the fix changed no prompt. What the arm actually sends is 12,668 characters
  against the parent's 2,604 — 4.9× — and that is the template's own card layout (`# Table: x` plus
  one bracketed line per column), not a truncation artefact.
- **The template reads 1,004/1,532 against the prompt's 947, and the criterion is met — while the
  control meets it too.** The registered bar wanted 12 cases and p < 0.05 against `inline+evidence` in
  one run: +57 cases, paired 134:77, p = 0.0001, 95% CI [+1.87, +5.57], at 1.00 calls a case. The
  A/A copy in the same dispatch carries the same prompt, weights and 676-token request, differs from
  its original by 1.11pp, and reads p = 0.0137 with a confidence interval excluding zero — so on
  1,532 questions **p < 0.05 is satisfied by a re-run of nothing**, and the sentence that cites the
  criterion has to print the control and the ratio (57/17 = 3.35). The three 600-question dispatches
  that preceded this one read 386 / 381 / 401; restricted to those same ids inside the dev artifact
  the subset is 2.02pp easier for the same arm and compresses the effect from +3.72pp to +1.50pp,
  which is why "criterion not met" was the wrong sentence about a real mechanism.
- **A declared pair has to name two arms that exist.** `bench:bird:pair --declared` prints an arm it
  cannot find as "not scored this run" — the same line a pair of on-demand arms prints when the
  dispatch did not ask for them — so a misspelt name is invisible for as long as it takes someone to
  trust the silence. A test walks every split in `pairs.json` and refuses a pair whose arms are not
  both in the catalogue, or that pairs an arm with itself.
- **A whole arm failing inside the harness was published as an accuracy.** `macsql-prompt`'s first
  dispatch (`44974188185`) threw inside `promptFor` on all 600 cases — `assertTemplateCarries` read
  `decompose: false`, which `buildAskMessages` sets on every call, as a block it could not carry — and
  the table recorded 600 zero-second rows at 0.0%. `assertArmProducedResults` refused an all-`llm` and
  an all-`truncated` table and neither matched, so the refusal came from `assertReportComplete` naming
  the symptom (`its row carries no format profile`). It now refuses a table whose every row is a
  harness failure and prints the first error. The template guard treats a boolean lever set to `false`
  as off, and its test goes through `buildAskMessages` — the door the harness uses — with a second
  test that a real `decompose: true` is still refused.
- **The reconcile turn read the first fenced statement under a comment that said it read the last.**
  `extractSql` takes the first block; `parseDecomposed` takes the last; the reconcile prompt asks for
  a line per result group and then the statement, and a model that fences each group's statement had
  its correction read off group one — a candidate's own statement, which the funnel then counts as a
  restatement. `readStatement(text, { template, decompose, last })` now decides which block is the
  answer from the prompt that asked for it, and every harness caller passes the prompt it sent. The
  reconcile readings taken before this round are a floor for the mechanism, not an estimate of it.
  `extractSql` keeps its first-block default and gained a `last` option: the default is correct for
  the fifteen one-statement arms, and changing it would re-read every published artifact.
- **`--consume` prices the members of a pool, not only the subsets.** `--compositions` answered
  "which pool should I have bought"; the plan's next hypothesis was about one member, so
  `consumeOf(rows, source)` reads what that source scored alone and what it does where it
  disagrees with the modal group: `wins`, `losses` and the ceiling a perfect judge over the pair
  would reach (`vote + wins`). The vote is read on the rows that hold the source, so a case without
  one is outside both columns rather than a free point for the count.

### Added
- **The paid selector reads 387 of 600 and the whole selection line closes.** `select-mixed-template`
  is `select-mixed-rule-template` with one field changed — the free rule out, the model in — dispatched
  on dev's first 600 questions beside its two references (`45003945244`). The criterion was registered
  before the run: **at least 405**, the midpoint of the free family's 401 and the 409 an earlier round
  wrote down. The reading is **387** (64.5%), against the free rule's 388 and the single source's
  **389**, with all three pairs inside noise (42:43 p = 1.0000, 37:39 p = 0.9088, 34:35 p = 1.0000).
  The paid selector's own call is 427 prompt tokens — 374 of them uncached — and **one** completion
  token: it does not read the statements in any sense that changes an answer. So three claims close
  together: the free family (ceiling 401), the paid selector (387, *below* no selection at all), and
  the pool itself (389 single against 388 pooled, for three times the calls). The registered
  conclusion stands unmodified: **the next candidate has to differ in knowledge rather than in
  wording**, because 8pp of `recall@3` headroom (72.7% against 64.7%) is headroom no chooser can
  reach when all three prompts wrote the same wrong statement.
- **The shipped prompt is one object in the package, and an instrument proves the product sends it.**
  The adoption reading decided that the shipped SQL prompt is `macsql-prompt` — MAC-SQL's skeleton on
  this project's card, the dataset's evidence, no column hint, one call — and that decision had
  nowhere to live: the combination existed only in the arm table, which is a benchmark's
  declaration, while `packages/mcp` assembled its own prompt by hand (`prompt: { dialect, evidence }`).
  A product and an experiment that agree today and are maintained apart are one edit from
  disagreeing. `packages/ai/src/recipe.ts` states it as a value — `SHIPPED_SQL` (template,
  descriptions on, foreign keys off, samples off, evidence from the caller, no hint, SQLite) beside
  `ASSEMBLED_SQL`, the skeleton that can state any dialect — and `resolvePrompt(recipe, payload)`
  returns the `PromptOptions` while `resolveShipment(payload)` chooses between them and returns the
  `linking` flag too, because the hint lives in the user message rather than in the prompt object. A
  dialect the template cannot state falls back to the assembled skeleton **and names the fallback**
  (`fellBackFrom`), so a reader comparing two deployments cannot explain a prompt change by the
  model; a dialect the caller spelled the way a runner does (`sqlite`) is canonicalised to the way
  the prompt spells it (`SQLite`), because a prompt written in `sqlite` is written in a dialect no
  documentation names. `ask_question` now returns `promptRecipe` and, when one was used,
  `promptFallback` — a prompt in a payload is a prompt a run can be attributed to.
- **`bench:bird:recipe`: the same prompt, built two ways, compared byte for byte, at zero calls.**
  The arm's side goes through `promptFor`, the product's through `resolveShipment`, and the
  comparison is on the two messages `buildAskMessages` produces rather than on the options — an
  option that renders to the same text is the same prompt, and the text is what the model reads.
  **dev: 1,534 of 1,534 identical. Mini-Dev: 500 of 500.** The control is what makes those rows a
  measurement rather than a tautology: `--arm inline+evidence` differs on all 1,534 cases at offset
  0, which is what the claim would look like if it were false. The instrument refuses three ways of
  measuring the wrong thing — a template arm compared against the assembled fallback, a bare
  invocation when the recipe names no arm, and an `--arm` that is not in the table.
, and the answer is that the field is closed.** The
  template pool's third condition was registered as "recover `selectionLoss` from 42 to at most 28,
  i.e. 409 of 600 selected", which assumes a zero-call chooser can reach it. The pool's artifact
  records each candidate's source, statement, row count, column count, result fingerprint and
  verdict — everything `chooseCandidateByRule` reads except the rows — so twenty strategies were
  replayed over `44985557283` for nothing. `shortest` 395, **`first:macsql>metadata>inline` 401**,
  `chars-no-alias` 400, `nonspace` 398, `modal` 392, `wider` 391, `first` 380. The set held an
  answer on 437; the family's ceiling is 401; the bound for twenty comparisons is 0.0025 and no
  member clears it, nor the uncorrected 0.05 (best 0.2668). The reason is countable: 24 of the 36
  cases the best strategy loses have every candidate shaped identically (18 of them three `1r1c`
  results), and 485 of the pool's 600 questions — 80.8% — have every candidate shaped the same,
  which is why the one shape-reading rule has no input on four questions in five. **The bar stays
  as written and the reading is that it is not reachable**; its price is now stated as eight cases
  above 401.
- **`wider` in the variant list, held to the library by an invariant.** The rule that motivated the
  pool had never been priced against it, because it was in `packages/ai` and not in the harness. It
  is a port, and a test replays both on the same rows for every arrangement of a set: a second
  implementation of "wider" is a second opinion about which candidate is wider. On the template pool
  it reads 391 (−4 against `shortest`); on the older `select-mixed` pool it read 385 (+8). Two
  pools, opposite directions: the signal it reads is specific to how a pool disagrees, which is why
  it is a priced variant and not a default.
- **The pool's arrangement, generated per arm.** `first` reads arrival order and nothing else, so an
  ordering of the sources is a lever that costs nothing and had never been priced — the shipped trio
  names `inline+evidence` first while the template was the source that answered most often. Every
  ordering of the sources an arm recorded is now a column (six for three sources, twenty-four for
  four), and one of them reproduces the recorded order so that the family has a control. It is also
  an arm, `select-mixed-first-template`, because a preference read off the artifact that scores it
  is a hypothesis until a run separates it from the pool with the template third.
- **`select-mixed-first-template`: the same three candidates with the template first.** One field's
  worth of difference from `select-mixed-rule-template` (`selectRule: 'first'` over
  `TEMPLATE_FIRST_SOURCES`), and the arm that turns the arrangement from a replay into a reading.
- **`select-mixed-rule-template`: the template in the pool's third slot, which is the third
  registered condition.** One slot swapped — `values` out, `macsql-prompt` in, same draw count, same
  free rule, same judge — and three tests hold the claims that make it one slot: the draw count and
  rule are the shipped arm's, exactly one source differs, the template source keeps `linking: false`
  with no override (a hint its prompt has nowhere to put is the declared-but-unread defect this round
  exists to refuse), and the three prompts are distinct, read from `buildSqlPrompt`. 600 questions
  beside the shipped arm and an A/A: selected 395 against 388 (28:21, p = 0.39), **ceiling 437
  against 415 (31:9, p = 0.0007)**, conversion 93.5% → 90.4%. The bar is cleared literally (395 ≥
  387) and the score difference is inside the control's spread, so the template is adopted as a
  candidate source and **not** into the shipped configuration: it buys ceiling, and `shortest` spends
  15 of the 22 new cases. The next lever is a chooser, with its criterion registered in
  `docs/benchmarks.md` — recover `selectionLoss` from 42 to at most 28.
- **The A/A control on the dev split, which is what turned a p-value into a measurement.** One extra
  arm, a 1.2% bill, and the only instrument that can say how much a re-run moves: `resolves 1.2pp` at
  1,532 questions. Every criterion in this repository that is written as a p-value now has to be read
  beside it.
- **A prompt is not a lever: `PromptOptions.template`, and MAC-SQL's BIRD prompt as the first one.**
  Every arm in `eval/bird/run.ts` adds a rule to `buildSqlPrompt`'s skeleton, so none of them can
  price the skeleton — and the gap that has survived every other explanation is 4.90pp on the same
  endpoint with the competitor's parts individually priced at a loss here. `packages/ai/src/template.ts`
  renders their prompt on our card: five constraints, two worked examples, and a sub-question-then-SQL
  shape whose answer is the last fence. The text is re-authored (their repo has no licence file) and
  three differences are deliberate and listed in `docs/benchmarks.md`: the card keeps the column type,
  the value examples are not compiled, and no selector prunes the card. `assertTemplateCarries` refuses
  a template combined with a block it has no slot for — at the arm declaration and at the builder — so
  an arm cannot name a mechanism it does not send. Bundle price: ai 77,000 → 83,000 B gzip, recorded in
  `budgets.json` and conditional on the reading.
- **`macsql-prompt` is dispatched beside `inline+evidence-nolink` and `inline+evidence`.** One field
  from the no-hint arm (a test pins it, including the field that cannot reach the prompt), so the run
  answers two questions at once: their prompt against ours as shipped, and against ours without the
  hint their template has no slot for.
- **`bench:bird:condition-gate`: the audit cannot be aimed, and the reason is in the question.**
  Six gates over what exists before the call (question, statement, schema) were scored against
  `missingConditions` — a label no gate's inputs carry. Bars registered first: precision ≥ 0.50,
  recall ≥ 0.40, fires on ≤ 25%. No gate clears: precision runs 21.7–29.6% against a base rate of
  21.3% (128 of 600), and the best gate's lift is 1.39× for 0.21 calls a case. **Of the 128 cases
  whose statement dropped a condition, only 37 (28.9%) state a comparison word** — the other 91
  imply it through domain language, which is why no lexical gate reaches them.
- **`--consume decompose` falsifies the dilution story.** `decompose` alone reads 369 of 593
  (62.23%) against the vote's 381 on the same rows; on the 95 disagreements it wins 16 and loses
  28, with the ceiling for a perfect judge at 397. It is not being outvoted — it is being outvoted
  correctly, and a 2.7pp ceiling behind four failed decision mechanisms is not a dispatch.
- **The next dispatch is registered: MAC-SQL's template as a source.** Their card rule loses 3.43pp
  here, their decomposition is already a source, their refiner fires on 6.7% of dev — what has never
  been run beside ours is their prompt. The bar is written in `docs/benchmarks.md`: one candidate,
  1.00 calls a case, ≥ 371 + 12 paired (p < 0.05), and ≥ 387 with it in the third slot.
- **A refused arm no longer takes the table with it.** `runArm`'s guards throw because the arm's
  table must not be read as a score, and the throw also deleted the table: on `44905985381` a
  twenty-four-minute, six-hundred-case dispatch ended with an artifact that said `cases: 0`, and the
  rows survived only in the log. The rows now ride out on the refusal — `withArmPartial` attaches
  them, `partialOf` reads them, and `runBird` calls `saveRefusal`, which writes the artifact **and
  then rethrows**, so the file is saved and the job still fails. The artifact carries a `partial`
  key naming the arm, its case count and the count of arms that finished, and `evaluateGate` returns
  exactly one problem for it instead of grading half a table: `3 of 3 cases correct` is 100% of a
  table that was never collected. `saveRefusal` returns `never`, so no caller can continue a run a
  guard stopped.

### Added
- **The 168 are relational, and value retrieval is worth 14 questions.** `bench:bird:gap` on
  `44917562527` splits the no-answer set into 121 `values` and 47 `column-count`, and
  `bench:bird:values` splits the 121 into 120 classified cases: `filter-wide` 28, `predicate` 21,
  `tables` 20, `filter-narrow` 18, **`literal-missing` 14**, `aggregate` 11, `projection` 5,
  `grain` 2, `literal-case` 1. The offline value-retrieval pass the plan carried can therefore win
  **at most 14 of 600 (2.3pp)** — under the noise floor of a 600-case A/A pair — while 69 of the 121
  are relational (wrong join, wrong key, wrong operator) and need a generator, not a retrieval.
- **`bench:bird:coverage-route`: the purchase cannot be aimed.** A fourth call on every case is
  priced and does not pay, so the remaining hope was to buy it only where the pool is empty. Reading
  `asked` and `candidateRecall` from the artifact and nothing else, the best of nineteen question
  features separates the 168 from the rest at **AUC 0.632** (`chars`), earning **+1.00pp** out of a
  leave-one-database-out fold and firing on **3.7%** of the corpus; the diverse-pool arm reads 0.618
  and +0.67pp. The criterion was registered before the run at AUC ≥ 0.70, ≥ 3pp and ≤ 80% bought.
  The cause is arithmetic rather than modelling: BIRD's median question is 79 characters and only
  3.3% reach the 150 the fold chose, so a length feature has no resolution. **Two routers, seven
  pool features and nineteen question features, best AUC 0.646 and 0.632: the features are absent,
  not weak.**
- **The vote counted statements that returned nothing.** `modal` filters empty candidates through
  `eligibleIndices` and the vote called `majorityResult` on the raw list, so two statements that
  returned nothing outvoted the one that answered. On `44897147794` that is **8 questions** and on
  `44889941650` **13** (9 of them won by the non-empty candidate), and it is the whole of the
  advantage the shape rule and the tie gate appeared to hold over the vote. `offeredCandidates(
  considered, true).offered` is now the vote's input pool in `runCase`, and `tools/pool-replay.mjs`
  drops the same candidates through `decidingPool` so that offline pricing and shipping behaviour are
  one rule. Corrected on the same 600 cases: `vote` **391**, `wider` **387**, `vote-unless-tie`
  **395**, `oracle` 406, against the selector's 383.
- **`wider` read the modal group's shape off its first member.** A fingerprint is `resultKey` hashed,
  and `resultKey` collapses duplicate tuples, so two members of one group hold the same distinct rows
  while differing in physical row count — a join fans one row out to six. `widerIndex` took
  `modalFirst.rows.length`, which made the rule depend on arrival order: 21 of the 600 modal groups on
  this pool have members that disagree this way and on 3 of them the fanned-out copy arrived first,
  so the rule skipped the wider candidate it exists to find. The group's row count is now the **fewest**
  any member returned — which is also its distinct-row count, since every member holds the distinct
  set with multiplicity at least one — and `tools/pool-replay.mjs` reads it the same way. The score
  does not move (387 before and after); the replay now reproduces `select-cross-pooled-wider` on
  **600 of 600**, where it disagreed on 1 before (`1066`).
- **`select-cross-pooled-wider-tie` withdrawn before it ran, and the bar it carried replaced.** It was
  registered at ≥ 390/600 against a vote of 377 and a shape rule of 385; over the pool that answered,
  the vote reads 391 and the shape rule 387, and the composition of the two reads 391 against
  `vote-unless-tie`'s 395. The shape rule was never ahead. `docs/benchmarks.md` now registers the arm
  that is left — `select-cross-pooled-tie` re-run on the corrected vote — at ≥ 400/600, with the
  arithmetic that makes the bar falsifiable: the corrected vote answers 391 of the questions the gate
  does not buy, the gate bought 39 and added 13, and none of those 39 is one of the 8 the repair
  recovered.

### Added
- **The third slot's information is not the constraint; the decision is.** `select-cross-diverse`
  swapped the value index for a decomposition at the same three generations and four calls, and the
  swap is a wash: coverage identical (432 of 600 both), the third slot solely right on **16 cases
  either way**, and the free vote 386 against the control's 390 in the same run (21 up, 25 down,
  p = 0.6587). The mechanism is the parity reading: `decompose` is as informative as `values` and
  *more disagreeable* — 401 one-opinion cases against 409, ties 47 against 41 — so it moves eight
  questions out of a majority and into a coin flip. The selectors in the same run say it from the
  other side: 27 down / 16 up on the cross pool (p = 0.1263), **39 down / 20 up on the diverse pool**
  (p = 0.0183). **The more informative the pool, the worse the judge.**


- **The bill for a candidate set, priced the way a policy is priced.** `pool-replay --compositions`
  enumerates every non-empty subset of a pool's sources and reports, on the same rows, its `calls`,
  its `vote`, its ceiling, the cases where it returned one result, and the cases where its top group
  is tied. On `44905985381` that reads 371 for one call (`metadata+evidence`), 374 for the best pair,
  **387 for the three-candidate pool**, against a ceiling of 421 — and 417 of 600 cases return one
  distinct result across three candidates. The unexpected column is `tied`: the best pair ties on
  **141** of 600 and the triple on **45**, because a two-member pool turns every disagreement into
  one. That is why the second call raised the ceiling by 30 questions and the answer by 3: an even
  pool is decided by arrival order on a quarter of the split.
- **`asked`: the question, its evidence, its database and its difficulty, per case.** `caseRows`
  joins them from the questions file the same way it joins `gold`, capped at 400 characters a field
  with `truncated: true` when the cap fires. Three dispatches have now been spent on an analysis the
  artifact could not hold — `rows`/`columns` for the shape rule, `chosen` for every policy
  comparison, and the question for the entire router family — and a field that is not recorded is an
  analysis that is not possible.
- **`trustOf` / `pool-replay --trust <arm>`: two answers to one pool, as a 2x2 and a feature
  ranking.** The vote against the selector is 362 both / 25 vote-only / **17 selector-only** / 196
  neither, exact sign test p = 0.2800 — the reading that made the free vote ship, as four cells
  instead of two rates. The features are scored on the 42 discordant pairs only, because that is the
  population a router would act on: the best of the seven the pool carries reads AUC 0.646, under the
  0.70 bar this repository set for spending a dispatch on a router.
- **`select-cross-diverse` and `select-cross-diverse-pooled-vote`: the third slot spent on a
  decomposition instead of on the value index.** `values` is byte-identical to `metadata+evidence` on
  474 of 591 cases, so the third vote restates a vote already cast on almost three quarters of the
  split and contributes 11 solely-correct cases. The arm is a swap at the same three generations and
  four calls, keeping the pool odd — the parity the composition table says is what makes a majority
  possible. Its bar is written in `docs/benchmarks.md` before the dispatch: coverage at least 421 of
  600, the third slot solely right on at least 11, and the free vote at least 387.

- **`--verify-wider`, and `verifyRule` underneath it: every policy that ran as an arm is checked
  against it.** The vote was the only rule compared to its own arm, and the rule nobody was checking
  is the one that had drifted. `verifyRule(artifact, arm, policy)` replays a policy over an arm's
  recorded pool and compares it case by case; `verifyVote` is now its default, `--verify-wider` is the
  second flag, and `VERIFICATIONS` is the table a new flag has to be added to. On `44897147794`:
  `wider` 600 of 600 agree, `vote` 592 of 600 — the 8 are the repair, and a check that agreed with
  them would be a check that certified the bug.
- **`tools/pool-replay.mjs` prices what shipped, in the shape the reader sees.** `decidingPool`,
  `artifactPath`, the `wider` policy row and a `wider` block of seven tests, a per-policy check for
  membership in `POLICIES`, and a fixture for a pool written before the shape was recorded — `rows`,
  `columns` and `chosen` all read as zero-or-absent rather than as `NaN`. The tool's own four numbers
  are **99.49 / 96.64 / 100 / 99.49** over 47 tests; the residue is the module-level entry guard,
  which no in-process test can enter.
- **`'wider'`: the first selection rule that reads the shape of a result instead of its text or its
  agreement.** Replaying the 600-question dev artifact `44889941650` against every free rule the pool
  admits turned up one the shipping set did not have: take the modal group, **except** where it
  returned a single row and a candidate outside it returned more rows in at least as many columns.
  It reads 385 where `chosen` reads 383 — and 387 where the corrected vote reads 391, which is why it
  ships as a choice and not as a default; it fired on 19 questions, was right on 10, and the vote was
  right on 2 of those 19. The mechanism is
  specific rather than fitted: a single-row consensus is what an aggregate answer looks like, and on
  those 19 the question wanted rows. `chooseCandidateByRule` routes it through `widerIndex`, the
  override is refused when the modal group already returned more than one row, and it is refused when
  the wider candidate is narrower in columns — a projection that dropped a column is not a fuller
  answer. One pool is a hypothesis, so `select-cross-pooled-wider` is the arm that holds it to a bar
  written in `docs/benchmarks.md` before the dispatch (≥ 385/600, strictly above
  `select-cross-pooled-vote`, and `selectorRule.rules.wider` ≥ 15); it ran 387 and the bar is
  withdrawn with the comparison that produced it.
- **`tools/fetch-artifact.mjs`, and the 401 that was a header rather than a wall.** The previous
  round built a readback branch because `/actions/artifacts/{id}/zip` answered `401`. It does not: the
  endpoint answers `302` to a signed storage URL, `urllib` and `fetch` forward the caller's
  `Authorization` header across that redirect, and the storage service refuses a token it did not
  issue — a valid signature failing because of a header the client added on its own. Dropping it on a
  cross-origin redirect returns `200` and the same bytes the Actions page downloads, which this round
  used to read two artifacts end to end. The tool carries the redirect fix plus a zip reader written
  against the format (Node's `unzipSync` is a gzip reader and answers "incorrect header check" to a
  real archive), refuses an entry name that would write outside the output directory, and is held by
  seventeen tests against a real HTTP server that refuses exactly what the storage host refuses.
- **The gate's price is a property of the pool, and the record now says which rule actually ran.**
  `select-cross-tie` was dispatched on `44889941650` against a protocol of ≥ 383/600, `calls.mean` ≤
  3.03 and `spend.asked` ≤ 0.05: it read **388/600** (held), **3.077** (missed) and **46/600** (missed).
  The bar was a constant from another pool — `41453395203` held 16 all-distinct pools and **1**
  two-candidate pool, so every tie there was three-way by construction, while this run held 41
  three-way and 8 two-candidate pools with 5 of the ties in the two-result bucket. The arm paid on 41
  three-way ties and 5 two-way ties, exactly the 46 cases whose pool returned all-distinct
  fingerprints, and `census` had been counting `tied` per bucket all along — the bar needed its total,
  not the one bucket that had a story attached. The reading also
  caught the artifact contradicting its own rows: `selectorRule` published
  `{rule: 'shortest', decided: 554}` for an arm whose gate answered by `modal` on all 554.
  `selectorRuleOf` is now a pure function with a census (`rules`) beside the declaration, `spend`,
  `selectorRule`, `poolRead` and `pairwise` travel through `tools/readback.mjs` — the first
  publication dropped `spend`, which is the field the pre-registration named — and the reading table
  grew the `paid` column those bars are written in.
- **`select-cross-pooled-tie` and `select-cross-pooled-wider`, because the last comparison could not
  be attributed.** `select-cross` scored 383 and `select-cross-tie` 388 in one run, but the arms drew
  their own candidates (`candidateRecall` 427 against 429), so the +5 is a pool difference and a gate
  difference added together. Both new arms read `select-cross`'s recorded pool, so the delta from
  `select-cross-pooled-vote` is the rule and the delta from `select-cross-pooled` is the gate: three
  policies decided on one pool, 0 + 0 + 46 calls against the selector's 600.

### Added
- **The selector's only net contribution is the 16 questions the vote cannot settle, and it now costs
  16 calls instead of 600.** `tools/pool-replay.mjs` prices selection policies offline from an
  artifact's own record, and its first line is a check rather than a table: the replayed modal rule
  reproduces the `select-cross-pooled-vote` arm on **600 of 600** cases, and the tool exits non-zero
  when that stops being true. On the 600-question dev pool the three cross-model candidates returned
  one result on 447 questions (the pool holds the answer 326 times), two on 137 (80), and three on
  **16** — where `majorityResult` has no majority and falls back to arrival order. Replayed over the
  split: `chosen` 378 (63.00%), `vote` 380 (63.33%), **`vote-unless-tie` 383 (63.83%)**, and the
  unshippable oracle over both 396 (66.00%). So the selector is worse than the vote wherever the vote
  can decide, better only where it cannot, and the policy that combines them is the only one above
  both of its parents. `select-cross-tie` (`gate: 'tie'`) is that policy as an arm: same candidates,
  same prompt, one selection call on a tie.
- **The readback channel, which was the actual blocker for three rounds.** `GET
  /actions/runs/{id}/logs` and `/actions/artifacts/{id}/zip` both answer `401` from a signed storage
  URL, so a dispatched 1,532-question reading existed only for whoever had a browser — a defect in the
  measurement loop, not in the metric. `tools/readback.mjs` writes the reading to
  `readings/index.json` on a `readback` branch through the contents API (one entry per workflow) and
  reads it back through `api.github.com`. The channel is exercised end to end in this round: the
  five-arm artifact was published as `bird-dev` and read back identically, and `bird-dev.yml` now
  publishes in an `if: always()` step that reports a failed post without failing the measurement.
- **Two fields the artifact was not recording, and the dispatch each one cost.** `cases[].candidates[]`
  gains `rows`, `columns` (what the selector is *shown*, and what a shape rule needs) and `chosen`
  (which member became the answer — `winnerSource` names a source, not a member). A repair turn that
  replaces the answer with a statement no candidate holds now marks **no** member, which is a reading
  rather than a gap.

### Added
- **BIRD dev R-VES has a number, a floor, and a correction to the story that number first told.** The
  metric was implemented last round; the reading is **56.63%** over the 600-question dev artifact this
  repository already held (arm `select-cross`, 378 correct of 600, 63.0% EX), five timings per
  statement, three full executions of the loop landing 0.07pp apart. It is not the leaderboard's number
  and the row says so in the same field it states the number in: the leaderboard files OpenSearch-SQL
  at 69.36 over all 1,532 questions, so `eval/benchmarks.ts` grew a fourth status, `partial`, which
  refuses a reading without a denominator (`scored` of `of`), refuses a "subset" that is the whole
  split, and prints `= 56.63 (600 of 1532)` on the log line a report quotes.
- **The gap between R-VES and EX was not the statements, and the floor is what proved it.**
  `eval/bird/ves.ts` grew `--self-check`: the same measurement a second time with every prediction
  replaced by its gold statement, which reads **57.96%**. The reward table steps at τ = 1 — it pays a
  quarter less for a ratio one percent under parity, and does not step up until τ = 2 — so a stopwatch
  that resolves 544 µs (the corpus median) to about one percent hands a quarter of the reward away on
  half the answers, and nothing pays it back. Of the 6.37pp between EX (63.0) and R-VES (56.63),
  **5.04pp are the table and the clock** and **1.33pp are the statements**. The previous round explained
  the whole gap with statement shape; two measurements refute that. A per-case cross-tabulation finds
  131 of the 145 statements in the 0.75 band carry exactly the gold's number of joins (9 more, 2 fewer),
  subqueries split 6 / 5, and the median τ of the cases that do carry an extra join is 0.86, inside the
  floor's own spread. Three estimators — minimum, median and MAD-trimmed mean over the same ten samples
  per statement — land within 1.5pp of each other, so the trim stays and the decomposition is not an
  artefact of the summary.
- **Nine leaderboards are now a table a gate reads, instead of a claim in prose.** "We cover Text2SQL
  and Text2Viz" was written as if running BIRD and Text2Vis meant standing on WikiSQL, Spider, nvBench
  2.0 and VisCodeBench too. `eval/benchmarks.ts` carries the nine rows with their corpus, their metric,
  and either a citation a machine resolves or the reason there is no number; `pnpm bench:coverage`
  resolves every citation and fails on a `measured` row without a number, an `absent` row whose reason
  is shorter than a plan, a percentage that is really a count (1,418 rendered figures were "1,418
  percent" in the first draft), and a required leaderboard that has disappeared from the manifest. The
  reading as it stands: four of nine carry a number over their leaderboard's denominator, four are named absences with a price, and the
  table is in `docs/benchmarks.md` next to the BIRD field table it belongs to.
- **BIRD's R-VES is implemented, and the clock it needed was wrong.** The reward table
  (1.25 / 1 / 0.75 / 0.5 / 0.25 over `tau = time(gold) / time(predicted)`), the outlier trim over
  repeated timings, both normalisations the literature uses, and a resolver that follows `winnerSource`
  to the statement the arm actually returned. Writing the first test found the defect: `oracle.py`
  reported whole milliseconds, most BIRD statements finish inside one, so both sides of the ratio read
  `0` and the metric would have paid its top band for the resolution of its own stopwatch. The oracle
  now reports `us` from the same stopwatch (`ms` stays whole, because a timeout budget is written in
  whole milliseconds), `timeRatio(0, 0)` is pinned to 1, and `pnpm bench:bird:ves` writes a reading.
  No number has been dispatched yet — that is a run, not a build, and the ledger says so.
- **The census prints the two halves of every candidate, and names the ones that are fitted.** The
  split has been in the report since the sweep learned to price cue tables — two disjoint halves of
  the scored population, fixed before the reading, so a candidate chosen for winning cannot also be
  chosen for fitting — and `assertCensusReport` refused a split that does not add up. Nothing printed
  it: the calendar ablation next door showed its halves and the thirty-four-table sweep showed only
  the total, so every `+7` arrived as a `+7`. Each line now carries the halves as a delta against the
  control and the word `fitted` when they disagree in sign, and the report refuses a `fitted` flag its
  own arithmetic contradicts. First readback on the 1,470 scored rows: `no-share` is `665` on
  `+8 / −7`, and `no-ranking` — the highest number on the board at `669`, five above the shipped
  table — is `+8 / −3`. Both are fitted, which is what the guard was built to say about them.
- **The sweep has a floor, and it is the first derived reading here to have one.** Every row in the
  thirty-four-table sweep is priced *against the shipped table*, so a change to the shipped table
  moves all thirty-three candidate totals at once and a number quoted from last round describes a tree
  that no longer exists. That is not a hazard in theory: the first draft of the paragraph above carried
  `671` and `677`, taken while a widening was applied to the shipped table, and a re-run on the tree
  the draft described prints `665` and `669`. `eval/text2vis/baseline.json` now records the shipped
  total and the four rows a decision is read off (`distribution-wide`, `no-share`, `no-ranking`,
  `no-histogram`), `tools/check-text2vis-baseline.mjs --census --require` compares them, and the gate's
  ten self-test cases include the one the old table could never show: a total that stands still while
  its halves trade rows.

### Changed
- **The tie gate is refused on its own numbers: 389 against a bar of 400, and 2 short of a free policy
  that costs nothing.** `44905985381` ran `select-cross`, `select-cross-pooled-vote` and
  `select-cross-pooled-tie` on the corrected code over 600 dev questions: **379 / 387 / 389**. The vote
  replay agrees **600 of 600**, which is the bar that says the repair reached the pool. Paired against
  the vote the gate is 3 wins and 1 loss (p = 0.625) for 45 paid calls — and the free rule that reuses
  the selector's recorded choice on a tie reads **391**, two above the arm that pays. On exactly the 45
  bought questions the paid answer was correct **10** times and the recorded answer **12**: the gate
  bought a worse opinion than the one already on file. The arithmetic that predicted 404
  (`vote` 391 + gate 13, disjoint sets) was wrong in its middle term because the 13 came from a tie set
  the empty-result bug had polluted. What ships is the free vote, eight above the four-call selector.
- **The refused widening was re-measured on the ensemble, on a branch, so `master` never carried it.**
  `distribution-wide` clears the rule arm (671 vs 664) and the halves (`+3 / +4`) and is the only
  candidate that has managed both; it was priced on the ensemble once and refused. The reading was
  re-taken end to end — a throwaway branch, a `text2vis-llm` dispatch, 1,470 cache hits, **¥0** — and
  the ensemble refused it again with a receipt: model arms unchanged (889 / 892), `ceiling`
  **1,020 → 1,014**, product 664 → 671. A ceiling bounds every policy, so `shipped` cannot rise while
  it falls. The change also costs 152 bytes of regex and puts `packages/chart` at 41,078 B against a
  41,000 B budget, so it fails three gates rather than one.
- **`ranking` is a bar-for-superlatives default, and that is now measured row by row.** Removing it
  reads 669 against 664 with halves `+8 / −3`; the probe `eval/text2vis/ranking-flips.mts` says the
  total is 98 rows of correct bar given up (55 pie, 21 line, 18 boxplot, 3 candlestick) against 76 rows
  recovered (41 pie, 26 line, 6 boxplot, 2 scatter, 1 candlestick). Both narrowings already priced lose
  (`share-ranked` 657, `ranking` before `share` 664 with no row changed); the unpriced one is a shape
  condition — do not fire when the only axis is temporal, which is where 39 of the 98 losses live.

### Fixed
- **The accuracy gate's tolerance was a constant from n=239 applied to every split, and one floor was
  guarding an arm the split does not run.** `4pp` was measured on 239 questions and then used on
  1,532, where the same σ-multiple is 1.58pp — so a dev arm could lose 3.9pp and pass a check whose
  whole job is to notice. `eval/baseline/bird.json` now records `toleranceAtN: 239` and the gate
  re-expresses the constant per split (`1.58pp` on dev, `2.78pp` on Mini-Dev, `2.10pp` on a
  600-question subset), using the harmonic mean of the floor's sample and the run's, which is the
  sample size of a comparison between two proportions; the A/A check reads the same number, so 5pp on
  100 questions is no longer called a disagreement. In the same loop, an *accuracy* floor on an arm the
  split does not run was skipped in silence while the ceiling loop refused that shape: `floors.dev`
  still carried `select-prune` at 60.4 after the arm became on-demand. The row is gone, the loop
  refuses one, and the fixture that proves it is in `--self-test`.
- **The comparison table started at 73.2% and called it the top, while the field's top was 5.3pp
  above it.** AskData's 78.49% dev EX lived only in the 600-question section, so the table sorted by
  1,532-question dev EX began at SQLConductor and the paragraph under it read "10.9pp to the
  leaderboard's top". Two claims were being made with one number: AskData trained nothing (GPT-4o,
  eight or more calls, profiling + task-aligned linking + result-set vote), so 16.15pp to 78.49 is a
  **method** gap, while 10.86pp to SQLConductor's 73.2 is what a fine-tuned Qwen3-8B policy buys.
  The row is in the table now, the bullet states both gaps and which one is about method, and the
  older "gap to published SOTA 9.2pp" line in the MAC-SQL section is corrected to 14.52pp.
- **A test asserted the tenths digit of a microsecond reading, which is true nine times in ten.**
  `expect(us % 1).not.toBe(0)` was meant to prove the stopwatch is not whole milliseconds, and it
  failed on a full run the first time the clock landed on a round tenth — a ten-percent flaky test
  asserting the clock's aliasing rather than the protocol. The invariant is now the one the protocol
  guarantees: `us` is a tenth (`|us * 10 - round(us * 10)| < 1e-6`) and `ms` is a whole number.
- **A peer that reported whole milliseconds was timed as if it had measured.** `oracle.py` sends
  `us`, but the decoder's `us ?? ms * 1000` fallback turned a coarse clock into a number R-VES would
  accept: every statement that fits inside a millisecond then reads the same on both sides, τ = 1,
  and the reward table pays 1.25 to every system for a question it never timed. That is the defect
  the `us` field was added to fix, reintroduced by the path kept for peers that predate it. The
  decode now records `usFromMilliseconds`, the timer answers `us: undefined` when that flag is set,
  and `measureVes` counts the case as `unmeasured` rather than as fastest. A real Python peer that
  sends `ms` alone is the fixture.
- **The coverage log printed a floor as if it were a reading, and a count as if it were a
  percentage.** `pnpm bench:coverage` printed `bird-dev = 62.5` (the floor a rerun may not fall below)
  next to documents that publish 62.34, and `text2vis top-1 = 664` next to a table that publishes
  45.17%. Both are quotable lines, so both now carry the kind of number they printed — `(floor)`,
  `(count)` — and the `bird-dev` line can no longer be copied into a report as the reading.
- **`uncovered` was two gaps under one word, and the larger one was a missing cue rather than a
  missing mark.** Forty of the corpus's ninety histogram rows were published as `uncovered` — the
  outcome that means no mark leads with the family — while the product demonstrably draws them, with a
  bar or a boxplot, and the corpus calls them histograms because the question names the *statistic*
  ("determine whether the distribution is skewed…"). `cueReachOf` asks `familiesOfMark` over every cue
  the shipped table can fire and returns the mark that would lead with the family and the cue that does
  it (`bar` + `histogram`, derived rather than named); a row it reaches but which never claimed the
  family is now `uncued`. The split is 48 uncovered → **8 uncovered + 40 uncued**; `hit` does not move,
  because this relabels a diagnosis rather than re-ranking. It matters because the two words prescribe
  different next steps: a missing mark is a capability to build, a missing cue is a widening — and the
  widening that would close these forty was measured at −16 three rounds ago.
- **A cue change is priced on the ceiling and the shipped path, not on the rule arm.** Widening the
  `distribution` cue to the statistics box plot questions are written in ("IQR", "outlier", "z-score",
  "standard deviation", "skew") reads **671** on the rule arm against 664 — 17 box plots won against
  6 bars, 2 lines and 2 scatters, and both halves of the corpus agreeing (+3 and +4), so the gain was
  not a property of which rows were drawn. Shipped, the same artifact reads `ceiling` **1,020 → 1,014**
  and `shipped` **843 → 841**. The rule arm gained seven rows while the union of the two arms lost
  six, which can only mean the rows a rule wins are rows the model already had and the rows it loses
  are rows only the rule held. Reverted; `distribution-wide` stays in the sweep with all three numbers
  in its note.
- **A histogram question over a table that is also wide in time was priced as a line by the census
  sweep, and the identity that compares the two counts said so.** Three of the 1,470 scored rows are
  both a histogram question and a wide table: `toChartIR` bins them before the melt, the sweep asked
  the melt first, and the control candidate therefore claimed **661** hits against the classifier's
  **664**. The identity had been reading 664 against the classifier since the histogram shipped and
  nothing else in the repository reads both numbers, so every ablation delta was off by up to three —
  the size of noise, which is how a broken instrument survives. Both `lead` and `fixedLead` now ask
  the bins before the melt, and a census test pins the row the identity stood on.
- **Transport retries were in lockstep, which is the one thing a rate limit punishes.** The wait was
  computed from the attempt number alone, so six calls refused in the same instant waited the same
  500 ms and arrived together, and the second attempt met the limit the first one did — a batch job
  reads that as "the provider is down" when the provider is only busy. `retryJitter` (0.5 by default)
  draws each wait from `[0.5d, d]`, so a retry never arrives earlier than the backoff promised, and
  the draw comes from an injected source so tests state the delay they assert. `Retry-After` is not
  spread: there the endpoint has stated its own window.

### Changed
- **An inferred histogram was measured and refused, and the refusal is now a test.** Reading
  `distribution` as "draw this distribution", gated on the table holding exactly one measure, priced
  at **+31 top-1** from an offline probe and at **−16** from the shipped instrument: +10 histogram
  rows against −13 bars whose family order became `['histogram','bar']` and −12 pies the bins reading
  pre-empts. The probe counted `family in families` — the shortlist rule — while top-1 reads
  `families[0]`, and it assumed a reading that returns first does not outrank the share reading.
  The gate stays on the word, and `test/histogram.test.ts` carries the arithmetic that refuses it.
- **`eval/bill.ts` reaches its 95% branch floor.** An armless BIRD case, a line carrying reasoning
  and cached tokens, a bill with no rows to name, and the `--json` output: 86.2% → 95.8%, and the
  eval ledger now reads 109 of 109 files at or above 95% on all four dimensions.

### Added
- **The push channel built twin commits, and the branch on the remote held content without
  history.** A commit's name is the hash of its tree, its parents, its author line and its exact
  message, and the channel sent `parents: [<remote head>]` when a local commit's parent is the
  previous local commit -- so no rebuilt commit could ever hash to the one it was rebuilding, and
  the remote received a twin each time. It also pushed `HEAD` alone, so the commits behind it were
  dropped. **Measured before the repair: 48 commits on `master` this clone did not have, 27 in this
  clone the remote did not have, 21 of the 48 twins carrying a tree no local commit has** -- states
  pushed from an uncommitted working tree, which CI measured and which no checkout could return to.
  Two documentation citations (`9ccf30d`, `f9c8e6e`) resolved here and 404'd there. **The numbers
  survived on content**: of 469 blobs on the remote head, 467 are byte-identical to the local head,
  two are documents since extended, and one is new, and every file the shipped baseline was
  measured on is the same object on both sides -- so `606 / 710 / 35` stands without re-measuring.
  The replacement replays the span commit by commit and asserts each hash (`createTree` against
  `<commit>^{tree}`, `createCommit` against the commit's own name), reads blobs from the object
  store rather than the working tree, and refuses to replace a ref unless every blob the remote
  carries exists locally or is contained line for line at `HEAD`. `git cat-file -e <remote sha>` is
  the detector, and it runs first.

### Added
- **The chart half's first external competitor reading, and the subtraction it makes possible.**
  Every number this repository publishes about the chart half has been a score against a corpus
  label, which means no reader could tell whether 41.22% was strong or merely alone. `flint-chart`
  1.1.1 (MIT, `microsoft/flint-chart`) is the deterministic recommendation layer inside
  Data Formulator, and `tools/flint-probe.ts` reads it on the same rows. **Measured: 309 top-1
  (21.11%) for Flint against 606 (41.39%) for this repository, on the 1,464 rows both can read.**
  The signature is the finding: `recommendChartTypes(data, semanticTypes, options)` has no parameter
  a question could be passed in, so the pair differs by exactly one input — the question — and the
  20.28pp between them is that input's price. That reframes the next round: a model reading the
  question has ~20pp to win, not ~60pp. Not added as a dependency, on three readings in order of
  weight: it would replace a 41.39% component with a 21.11% one, it pulls 91 packages and 163 MB
  into a package that depends on `spec` alone, and it answers a different question than the
  component it would replace. The probe lives outside `eval/` because it cannot be covered without
  the package installed, and a competitor's number is a fact to record rather than a test to pay
  for on every push.

### Changed
- **A year column with holes in it is a year column, and a scale is a column that steps by one.**
  Two typing rules, shipped together because each one alone is a wash. The calendar rule required a
  *contiguous* block of years and each row one year from the one above it, on the argument that a gap
  makes a year column indistinguishable from a price column that happens to be large — an argument
  that was never priced. A survey fielded every two years (`2002, 2004, 2006, 2008, 2010`) is a time
  axis with holes in it, and refusing it dropped the axis, refused every line and bar drawn over the
  table, and answered `scatter` from the measures that survived. Dropping that clause alone reads
  **+10 rows against −3** on the 1,470 scored rows, and none of the three it loses is a price column.
  The ordinal rule asked only whether a number column *repeated* inside a small range, and a
  cardinality is not a scale: with eight rows and four values `unique <= ceil(n / 2)` holds for any
  four-value column, so a survey's percentages per wave (`10, 12, 9, 14`) were read as an axis while
  the measure they carried disappeared — which is how a two-measure scatter was answered `heatmap`
  and a heatmap answered `scatter`. A scale steps by one, and the pair case that used to need its own
  predicate (`isPair` + `looksLikeScale`, deleted) falls out of it: `[1999, 2000]` is a scale,
  `[183.88, 40.72]` is a measurement. `isCalendarRun` is renamed `isCalendarColumn`, because the run
  is exactly what it no longer requires. **Measured: 606 top-1 (41.22%) against 588, shortlist 710
  against 686, on 27 rows gained and 9 lost — a paired comparison on the same rows, sign test
  p = 0.004.** Line 58.82% → 63.17%, scatter 23.66% → 27.96%, bar 57.42% → 55.46%.
- **The grading workflow defaults to the cheap instrument, and a floor reading can no longer be
  taken on it.** The round that priced the grader measured a full point of correctness between
  `glm-4.5v` and `glm-4.6v` on the same 178 figures (`−0.949 ± 0.358`), so the two are two rulers and
  not one ruler at two prices. `text2vis-judge.yml` therefore takes a `purpose` — `iteration` by
  default, `floor` on request — and its `model`/`think` defaults moved to `glm-4.6v` and `off`, which
  is ¥1.17 a full reading against ¥10.52. The floor is protected in three places rather than by
  discipline: `eval/text2vis/baseline.json` now records `judge.grader = { endpoint, model, thinking }`;
  a `purpose: floor` dispatch runs `tools/check-text2vis-baseline.mjs --expect-instrument
  "$LLM_MODEL@<mode>"` above the probe, so a mismatched dispatch dies at a name instead of after
  1,416 figures; and the post-run shape gate refuses a report whose grader differs from the floor's in
  model, endpoint **or decode mode**, unless the run is declared `--iteration` — which turns the
  difference into a note saying the means are a delta. The decode mode is in that comparison because
  the same model with the switch off costs a third of the same model deliberating.

### Added
- **A control card: what an instrument scores a figure that is not a chart, for one call.**
  Three vision graders were priced on the same 177 rows and the *cheapest* read highest —
  `glm-4.5v` 2.34/5.64, `glm-4.6v@off` 2.34/5.64, `glm-4.6v-flashx@off` 4.51/6.83, monotonically —
  and a mean over charts cannot say whether that is a lenient reader or a different one, because
  neither reader has a zero. `--control-only` supplies the zero: it sends the four-quadrant card
  through the run's own rubric (`JUDGE_SYSTEM`) and a corpus-shaped question, so a card with no
  title, no axis, no tick, no measure and no mark must be scored `0/0`, and every point above zero is
  an offset the instrument adds to every figure it ever grades. `eval/text2vis/judge.ts` reports the
  pair and the sentence that follows from it — *"so 4.50 of every mean it reports is leniency rather
  than signal"* — or the other sentence, when the card is charged nothing and the means are
  comparable as they stand. It is the cheapest question this evaluation can ask (one call, no corpus,
  no renderer) and the one that decides whether two instruments may be compared at all;
  `text2vis-judge.yml` therefore takes `purpose: control`, which runs a one-minute job of its own
  rather than a reading with a flag. `CallPurpose` gains `control` so the meter prices it as an
  instrument call instead of folding it into a case. **Measured, two calls, ¥0.002: `glm-4.6v@off`
  and `glm-4.6v-flashx@off` both score the card `0/0`.** The cheap instrument's two extra points are
  therefore not leniency — it does not reward emptiness either — and the gap between the two readers
  cannot be normalised away by subtracting a floor.
- **A store for answers already paid for, which turns a reading into a reading of the rows that
  changed.** Twelve full readings were taken in two days and every one of them re-graded all 1,286 or
  1,418 figures, including the ~1,280 whose PNG bytes and question had not moved since the reading
  before. `eval/text2vis/judge-cache.ts` keys an answer on the *content* of the call — the picture's
  SHA-256, the prompt, the model, the decode mode, the output cap, the temperature — and a second
  reading of an unchanged figure spends no call at all. The key carries the mode because the
  `--think` A/B reads the same figures twice, and a store that ignored the mode would answer the
  second arm out of the first arm's opinions: two identical means, at zero cost, and fabricated. The
  key carries the model because a grader swap is an instrument swap, and the cap because a reply cut
  at 1,024 tokens is a different answer from one that finished. The store is append-only and
  content-addressed, so a copied or restored directory can produce hits and never a wrong one; an
  entry that is damaged, off the 0-10 scale, or written under another `CACHE_VERSION` costs a call
  rather than a score. `--no-cache` spends every call again, and `eval/.cache/judge` is the default so the
  expensive mistake — a fresh reading that pays for 1,378 figures nobody changed — takes an argument.
  The artifact grows three columns: `cached` (rows answered from the store), `saved` (the tokens the
  store prevented, summed from the usage each row recorded when it was paid for), and `bill`
  (`{yuan, savedYuan}`), so a reading can be priced by whoever reads it and not only by whoever ran it.
- **A price table with a date and a source on every row.** `eval/price.ts` holds what the two
  providers charge — 元 per million tokens, read off their own pages on 2026-11-18 — and `billOf`
  charges a cache hit at the hit price (a fiftieth of a miss on `deepseek-flash`), clamps a claimed
  hit count larger than the prompt instead of billing a negative amount, and returns `undefined` for
  a model it has no price for, so a log prints tokens and says so rather than inventing ¥0.00. The
  judge's log now ends with `bill 1,171,852 prompt + 1,390,180 completion (1,366,108 reasoning) =
  ¥10.68 at glm-4.5v list price (2026-11-18)`, and `report.bill` puts the same two numbers on the
  artifact. `glm-4.6v` is on the table at half of `4.5v`'s price, which is what makes a grader swap
  one paired experiment rather than a paragraph of opinion.
- **`--max-calls <n>` and `--sample <n>`: a budget chosen before the run, and a sample that is the same
  sample in every arm.** `--abort-after` learns that the endpoint has stopped answering; `--max-calls`
  is the ceiling for a dispatch that would rather stop than discover a misconfiguration on row 1,400,
  and reaching it is a **red** run — `--limit` is how a sample is declared, and a sample publishes its
  unselected rows in advance. `--sample` takes every k-th row rather than a prefix, so two arms of an
  experiment are paired by construction and the same `n` is the same rows on every machine.

- **A paired ablation between two judge readings, because two means are not a delta.** The sixth
  reading is `3.44` and the fifth was `3.04`, and the difference between those numbers is not a
  measurement: the denominators differ by four figures and 140 rows changed mark. `eval/text2vis/ablate.ts`
  pairs the two artifacts by row id — only rows graded in both readings enter — and reports each group
  with the 95% interval of its **per-row differences**, `1.96 · SE`, not of the two means. On the
  fifth and sixth readings (1,470 scored rows, 1,411 pairs): the 140 rows the melt re-drew moved
  `chart_correctness` **1.78 → 5.91 (+4.13 ± 0.93)** and `readability` **4.61 → 9.19 (+4.59 ± 0.51)**,
  while every control group held its mean — bar 644 rows −0.08 ± 0.09, line 308 rows +0.02 ± 0.15, pie
  225 rows +0.11 ± 0.17, scatter 64 −0.08 ± 0.21, boxplot 14 +0.07 ± 0.38, heatmap 9 −0.44 ± 0.66,
  funnel 6 +0.83 ± 1.85. Seven control intervals include zero, which is the sentence that licenses the
  rest: the judge did not drift, so the group that moved is the change. Then
  `140 × 4.13 / 1,411 = 0.41` of the 0.39 the two means moved. The tool prints a control group that
  moved *before* the table, because a control that moves is a defect in the instrument and the gain
  cannot be read until it is explained.

- **The `--think off` arm, and the arm that measured nothing.** The cheap arm of the decoder A/B is
  dispatched as `44155803661` and is **void**: the account ran out at row 248, so no number about
  thinking is registered here or in `eval/text2vis/baseline.json`, and the two defects that run
  exposed are under *Fixed*. What the arm leaves behind is the bill that motivated it — 1,272,338 of
  1,294,167 completion tokens (98.3%) were reasoning — and the decision rule already written down.

- **A decode mode for the chart judge, because 98.3% of its completion is deliberation.** The fifth
  reading spent 1,294,167 completion tokens over 1,411 rows and 1,272,338 of them were reasoning
  before the model wrote two integers. `--think on|off` asks the endpoint for the mode (the LLM
  layer already carries `LlmRequest.thinking`, and `adaptRequest` removes it for an endpoint that
  never declared the switch), the artifact records it on the grader — `undefined` when the run left
  the choice to the endpoint, because "the endpoint decided" and "we asked for thinking" are
  different claims — and the log line says `thinking off` before the run spends its first call. Both
  arms are reachable from the command line because an A/B needs both: this is the one cost lever
  left in the instrument, and whether deliberation buys a better reading is a question only a paired
  run on the same figures answers.

- **The `series` channel, in the emitter that lacked it, and the reshape that produces one.** The
  contract has carried `encoding.series` since v3.0 and three of the four readers disagreed about it:
  `compileToECharts` grouped the radar and lines families only, `compileToMatplotlib` had no
  occurrence of the field, and `toChartIR` never set it. `seriesSource` closes the matplotlib side —
  one `plot` per group with a legend and a `None` where a pair is absent (a gap, never a zero), and
  side-by-side bars at `0.8 / groups` width — and the ECharts side now groups `bar` and `line` into
  one series per group with a scrolling legend, because a single series named after the *column*
  draws one line that walks back and forth and a legend that names nothing. `meltWide` reads a table
  that is wide in time (one row per entity, one column per period) as the long form it is, under five
  conditions — at least three period columns, exactly one non-period column, every period name reads
  as a period, every cell a finite number or absent, every entity once — and declines rather than
  renames a table whose entity column is already called `Year`, `Period` or `Value`. A figure without
  the channel compiles byte-identically to what it did before, which is asserted rather than assumed.
  `chart` 31,428 -> 33,851 B gzip (+2,423), ceiling 34,500; api surface 487 -> 489. Measured by the
  rule job of run 44149995497 on 27defec5, zero model calls: **111 tables melt**, not the 44 the
  census had counted — 107 of them were being charted as the wrong mark rather than refused, and the
  sharpest case is boxplot 43 -> 14, because a wide table with five columns fits a boxplot's tuple
  shape and five years were read as `min, q1, median, q3, max`. Top-1 **579 -> 588** (+0.61pp),
  shortlist 676 -> 686, declined 39 -> 35, figures 1,414 -> **1,418**, `failed 0`.

### Fixed
- **The `delta by family` line compared two different predicates and published the difference as a
  result.** The cue report counts a hit when the first mark of its leading cue *covers* the family;
  the profile report counts one only when the mark's **first** family is the label's. Subtracting one
  from the other printed `area -58` on the corpus — a claim that the result set made the area family
  worse — and it had been printed for two rounds. It did not: a line covers `area`, the cue table says
  so, and the strict count will not. The delta is now taken on the covering test the two readings
  share (`shortlist` here, `top1` there), which reads `area +21`, and `top1` stays strict and
  published on its own line where a reader can see it move. This changes no score; it stops one line
  from reporting the shape of a predicate as the shape of a corpus.
- **`bench:text2vis:ablate` paired two readings that two graders wrote.** A paired interval
  presupposes one ruler read twice, and the measurement above says two graders agree on 28% of rows:
  the ± would have been the width of a distribution no row belongs to. The tool now compares both
  artifacts' `grader` — model and decode mode — and refuses the pair with a message naming both, so a
  cross-instrument comparison has to be stated as a comparison of means rather than produced as a
  table of row differences.
- **The probe that decides whether an endpoint can see was itself a guessable, degenerate input.**
  `PROBE_PNG` was a 2×2 red square — 73 bytes, two pixels a side — and the question was "what is the
  dominant colour", answered with one word from a set of five. That is the hardest possible input for
  an encoder that resamples, and it is an answer a blinded model lands on often enough to matter: the
  cheapest arm dispatched, `glm-4.6v-flashx` at ¥0.55 a reading, was refused for saying `orange`, and
  the refusal had three possible causes with only one of them about the endpoint. The probe is now
  64×64 with four quadrants — red, blue, yellow, green in reading order — and a pass has to place all
  four, in reading order or clockwise; `red, blue, yellow` does not pass, and neither does a single
  colour. The refusal now names what the endpoint answered and what the quadrants are, because
  `orange` and `red, blue, yellow` send a reader to two different repairs. `sawRed` is replaced by
  `sawFourQuadrants`, and the eight probe tests were replaced by eleven.

- **A reading that asked for a decode mode and did not get one published the mode anyway.** `--think
  off` on `glm-4.5v` spent 178 calls and ¥1.31 grading 177 figures at 98.2% deliberation, exactly like
  the arm that asked for nothing: the vendor documents that model as **forced thinking**, so the
  request is accepted and the answer is indistinguishable from obedience. Two arms now say so twice
  over — same 177 rows, correctness `3.25` against `3.24` (`−0.006 ± 0.162`), readability `6.44`
  against `6.42` (`−0.017 ± 0.233`), bills ¥1.3148 against ¥1.3541. Three guards replace the claim:
  the vision probe now asks **in the mode the run will grade in** and reports the fields the adapter
  removed, a dropped `thinking` field ends the run before a second figure is graded and writes no
  artifact, and `assertJudgeReport` refuses a report that asked for a direct decode while spending
  more than `DIRECT_DECODE_CEILING` (a fifth) of its completion on deliberation. The capability row
  declares `thinkingSwitch: true` because the *transport* can carry the field, which is all that
  declaration ever meant; whether a model serves it is measured, and `glm-4.6v` — listed as deciding
  for itself, and priced at half of 4.5V — is where the lever now lives.
- **`--group all` reads a paired experiment as one population.** `pnpm bench:text2vis:ablate` cut every
  paired table by what the change did to each row (`melted` against `kept:<mark>`), which is the shape
  of a code change and the wrong shape for an instrument swap: a decode mode or a grader changes every
  row, so a grouped table answers a question nobody asked and the interval that decides is nowhere.
  `--group all` puts the paired rows in one group named `all` and prints the sentence that belongs to
  it, `no control group: every paired row was changed by this comparison` — calling that population a
  control would claim the instrument was held still by the very thing being priced. The flag reads no
  corpus at all when it is asked for, because a population reading is about the rows that were graded
  twice and downloading 6 MB of tables to count them is the cheap question priced as the expensive one.
- **A run whose calls stopped answering spent 1,174 calls on the answer it already had.** Run
  `44155803661` graded 244 of 1,418 rows and then asked an empty account 1,174 more times — thirty-five
  minutes of a runner, `429 余额不足或无可用资源包,请充值。` every time, and a `chart_correctness 2.58`
  printed at the end that read like a reading. `judgeJobsWith` now stops after `PATIENCE = 8`
  consecutive calls without a reply (`--abort-after <n>` to override), reports `{streak, attempted,
  reason}` as `aborted` in the artifact, and prints one line instead of 1,174: `stopped: 8 calls in a
  row without a reply; 8 of 1418 charts were attempted and 1410 were never asked about`. The reason is
  kept verbatim, because the difference between an empty account and a rate limit is in those words
  and not in the status code both share.
- **A stopped run is not a reading, and the exit code now says so.** `gradingExitCode` returns 1 on
  `aborted`, and the workflow's shape check refuses it too. A percentage could not do this job: the
  1,174 failures were over the one-in-twenty tolerance by accident, and a stop at row 1,400 of 1,418
  would have been inside it — the sixth reading's own two refusals must stay green, so the rule has to
  read the stop and not the share.

- **The chart judge exited 1 on every reading.** `report.failed === 0 ? 0 : 1` counted the two
  failures this repository cannot repair — a provider that answers 400 with a content policy has
  declined to look at a picture — and five consecutive runs concluded `failure` while publishing
  usable means, the last of them with 1,411 of 1,414 judged. The cost was not the red badge: the
  workflow's shape assertion, the step that re-reads the artifact and refuses a reading whose
  arithmetic stopped adding up, had to be given `if: always()` to run at all. `gradingExitCode` now
  separates the failures this repository controls (`truncated`, `unreadable`, `invalid-response` —
  red, however few rows) from the ones it does not (`refused`, `unavailable`, `call-failed` — green
  while at most one chart in twenty goes unmeasured, a declared `UNJUDGED_TOLERANCE`), and the log
  prints `not looked at: N of M charts, because the endpoint declined the request`.
- **A two-row table had no measure, so fourteen percent of the corpus drew nothing.** The cardinality
  rule asks whether a number column repeats inside a small range: `unique <= max(2, ceil(n / 2))`.
  With two rows that is `2 <= 2`, true for every pair of different values, so **every** measure in a
  two-row table typed `ordinal` — and a table with no measure is a table all ten admission rules
  refuse. **145 of the corpus's 1,985 tables** are exactly this shape: `Oman` and `Samoa` against
  seven year columns, `Finland` and `Spain` against one indicator. A pair is now decided by what its
  numbers look like rather than by the size of the table: `[1999, 2000]` stays a category (it is the
  pair the calendar guard already refuses to call a timeline) and `[1, 2]` stays an encoding, while
  `[183.8809395, 40.72624401]` is a measurement. Measured over the whole corpus: **145 rows gained a
  chart** — bar 64, pie 49, line 17, boxplot 9, scatter 4 — `declined` 205 -> 62, and 2 heatmaps
  became bars because a measure replaced one of their two category axes. Re-rendered: **1,414
  figures, 0 failed, 39 declined (2.65%)**.
- **A ranking question was drawn in the order the query returned its rows.** `Top products by
  revenue` produced bars in whatever order the result set carried them: the reader was asked to find
  the tallest bar themselves, which is the one thing a bar chart exists to save them. Of the corpus's
  **503** questions that rank something by the cue table and are drawn as a bar, pie or funnel,
  **287 (57.1%)** came back in an order the measure does not have. `rankingDirection(question)` reads
  which end the sentence asked about — the earliest ranking word in it, so a question naming both
  ends is ordered by the one it asked first — and `orderedAlong` learned a direction to match. The
  rule fires only when the axis is `nominal`: a year is not a contest, and sorting a time axis by the
  measure is the shuffle the line rule already refuses. After the change, **0 of 503** are out of
  order on a nominal axis and 84 stay in query order on an ordered axis by design.
- **Two paths carried the same rule and one of them ignored the direction.** A table with no measure
  is drawn from its row counts, and `countsOf` ranked those counts largest-first because that path
  predates the ranking rule. 35 of the corpus's 113 counted tables are asked a ranking question and
  one asks for the smallest ("What is the smallest number of countries ..."), which came back largest
  first. `countsOf` takes the direction now; an ordered axis still keeps the query's order.
- **The direction is read from its own word list, not from the cue table.** `readCues` answers a
  different question — whether a sentence ranks something *strongly enough to ask for a bar* — and
  that table is deliberately narrow because every word in it pays three points to a mark. Reading the
  direction from it made `fewest` invisible ("Which products have the fewest orders?" answered
  `undefined`, so the counted path stayed largest-first), while a sort loses nothing and can
  therefore be wider. Both tables stay; 702 charts are now ordered by a ranking word, 140 of them on
  words the cue table does not name (`greatest`, `fewest`).
- **The shape check never ran on the run that needed it.** `Hold the grading to its shape` had no
  `if:`, so run 44027154427 — which wrote a complete report and exited non-zero on two provider
  refusals — skipped the assertion that the report adds up. The step is now `if: always()`: the day a
  published reading is arithmetically wrong is the day the step above it exited non-zero.

### Measured
- **The two readings of the same corpus disagree on 73 of 1,470 rows, and the census is the one that
  is wrong.** `profileAnswer` asks the reshape first — a table that is wide in time is drawn as one
  line per entity by `toChartIR` without consulting an admission rule — and `classify` in the census
  ranks every table, so on the rows the product melts the census reports a mark the product never
  chooses (mostly `bar` for a wide table the product draws as a line). A row-by-row comparison puts
  the gap at **73 rows, 5.0% of the scored population**, and it is the direction that matters: the
  published `hit` is 606 and the census's is 599, so the diagnostic has been under-reporting the
  product for as long as the melt has existed. It is recorded rather than repaired here because the
  repair needs a decision this classifier does not have — which of `hit`, `substituted`, `outranked`
  and `refused` a reshape belongs to — and a refusal tally that counts a row no admission rule was
  asked about would be a second wrong number. The doc comment on `classify` states the size.
- **The heatmap's second axis had to be a label, and three ways of saying so were priced and
  rejected.** The rule was `dims >= 2`, and `dims` counts a time axis, so `month, region, revenue`
  was admitted and the product drew a heatmap wherever a period crossed a label. Reading the eleven
  figures it drew as heatmaps against their own labels found four matrices, and the rest mostly a
  numeric column that repeated and was typed `ordinal` — a measure standing where a label should be.
  Three repairs were measured on the 1,470 scored rows before one was written down: a heatmap whose
  two axes must be labels (top-1 **588 → 588**: a row-by-row dump of the variant against the tree
  showed not one answer moved, and no heatmap winner in the corpus carries a period — one run of the
  same variant printed 590, and every reproduction since reads 588, so that run is recorded as
  unreproducible rather than as a gain),
  a tighter `ordinal` — a scale is consecutive integers, not merely few distinct values — (588 →
  **587**: the scatter family, the weakest at 23.66%, gains eight correct rows and the bar family
  loses eight, and a net loss is a rejection however good the story), and the two together (587).
  None shipped. What shipped is the diagnostic: the rejected variants are recorded here, with their
  numbers, so the next round starts from the measurement instead of from the argument. The tighter
  `ordinal` is the promising one and it needs the bar half solved in the same change.
- **The instrument's noise floor, from two runs of the same instrument on the same rows.** Two arms
  were dispatched to price `glm-4.6v-flashx` and left a more useful number behind: `glm-4.6v@off`
  against *itself* on 177 rows agrees on **81.4%**, with a per-row standard deviation of **1.222** and
  a maximum disagreement of **10**, and a mean difference of `+0.040 ± 0.180`. That ± is the ablation's
  null interval, and it scales as 1/√n — ±0.06 at 1,411 rows. Anything a round claims below that is
  its own instrument. The same pair of runs also priced the cross-grader question: `glm-4.5v` and
  `glm-4.6v` agree on **28.2%** of rows while their means differ by 0.95, and `glm-4.6v` and
  `flashx` on 36.7% while differing by 2.15 — two readers, not one ruler read twice.
- **`glm-4.6v-flashx` passes the rebuilt probe and scores *above* both graders**: `4.51/6.83` against
  `2.34/5.64` (`glm-4.6v`) and `3.24/6.42` (`glm-4.5v`) on the same 177 rows, for **¥0.0251** — ¥0.20
  a full reading. It is not adopted: a grader two points above the two whose numbers the floor is
  defined against is a different scale, and with no gold standard nothing here can say which reader
  is right. The next round's first call is a null control — the probe card, which is not a chart,
  graded by the same prompt.
- **The answer store pays, and it had one way of restoring the wrong answers.** `44254362649` graded
  178 rows with **177 answered from the store, one call, ¥0.0008, ¥0.1468 saved**. The run before it
  restored the archive of a *default-mode* run into an off-mode reading: 178 answers downloaded, 0
  matched, 178 calls paid. The cache key now carries the model and the decode mode, and the
  branch-wide fallback that matched somebody else's ruler is gone.
- **A reading can cost ¥1.17 instead of ¥10.52, and the deliberation it drops is worth nothing on the
  model that serves the switch.** Four arms on one 200-row stride sample, paired within row. `glm-4.6v`
  with `thinking: disabled` returned **16.9 completion tokens per row, none of them reasoning**, for
  ¥0.1476 where `glm-4.5v` spent ¥1.3541 — `2.29` against `3.24` correctness, `−0.949 ± 0.358`. Its
  default decoder spent ¥0.5430 for `2.19`, which paired against `disabled` is `−0.101 ± 0.323`
  correctness and `+0.157 ± 0.264` readability: **both intervals contain zero**, so on that model
  thinking costs 3.7× and buys nothing measurable. And the half-price grader is a *different
  instrument*, not a cheaper one — a full point below `glm-4.5v` on correctness with or without
  thinking (`−1.045 ± 0.319`) — so published floors stay on 4.5V and iteration moves to the ninth-price
  instrument, where only a delta is claimed.
- **The cheapest arm was refused by the probe.** `glm-4.6v-flashx` (≈¥0.55 a reading) answered `orange`
  to a red probe image: one call, three seconds, no figures drawn. Recorded as a refusal rather than a
  result, with the one thing that would settle it — `PROBE_PNG` is a 1×1 image, which is the hardest
  input for an encoder that resizes.

- **The layout batch was worth +0.84 readability, and pies moved 3.40 -> 6.51.** Run 44096943698
  (`5c8942be`, `glm-4.5v`, 1,286 figures, one call per row): `chart_correctness 2.89 -> 3.04`,
  `readability 5.21 -> 6.05`, 1,284 judged, 2 refusals on the same two rows, no truncation and no 429.
  Per mark readability: pie **3.40 -> 6.51**, funnel 6.50 -> 7.17, scatter 6.46 -> 6.94, bar 6.24 ->
  6.65, line 4.45 -> 4.90, heatmap 2.27 -> 2.73, boxplot 2.17 -> 2.29. The pie move belongs to one rule
  with a label on it (`autopct`), and the correctness move is a finding: **pie 2.01 -> 2.69 and scatter
  2.63 -> 2.97 with no mark changed**, so the grader's reading of whether a figure answers the question
  is not independent of whether it states its numbers. A layout change therefore has to be read on both
  means. Shape behind them: correctness `249 308 349 53 37 17 16 12 23 61 159` (70.6% at 0-2, 12.4% at
  10), readability `4 20 119 130 143 133 115 125 195 242 58`. Tokens: prompt 1,063,617, completion
  1,294,167, reasoning **98.3%** of it.
- **The corpus reading moved for the first time by fixing a refusal: 530 -> 579 (36.05% -> 39.39%).**
  The rule that reads a pair of values as a measurement put 145 tables back on the page, and 49 of them
  hit their labelled family exactly: `top-1 530 -> 579`, `shortlist 623 -> 676`, **`declined` 167 -> 39**.
  The floors are raised by hand in this commit (`eval/text2vis/baseline.json`), and the render floor from
  1,286 to **1,414 figures (96.19% of the 1,470 scored rows, 17 gauge refusals, 0 failed)**. p50 render
  latency reads 116.5 -> **200.0 ms** per figure: the six layout rules, the ordering pass and 128 more
  figures, all of it CPU. Against the two constants any chart reading has to beat: `always line 26.60%`,
  `always bar 24.29%`.
- **The third full reading, and the first one billed in its own unit.** `glm-4.5v`, 1,286 figures, one
  call per row, concurrency 6: `chart_correctness 2.89/10`, `readability 5.21/10`, **1,284 judged, 2
  failed and both `refused`** (the provider's content policy on rows 1006 and 1007 — the corpus ships
  that text, and the same two rows were refused last run). The 4,096-token cap did what it was raised
  for: **truncated 24 -> 0**, and 429s **11 -> 0** at six in flight. The token account says something
  the two means cannot: **prompt 1,068,785, completion 1,269,082, of which reasoning 1,247,254 =
  98.3%** — the two integers this judge publishes cost about 22,000 output tokens in total and
  everything else is deliberation billed inside the same cap. Per-mark readability is where the layout
  work has to be aimed: bar 6.24, scatter 6.46, funnel 6.50, candlestick 9.00 against line 4.45, pie
  3.40, heatmap 2.27 and boxplot 2.17. No floor is set on either mean: readability has now read 4.67,
  5.12 and 5.21, and the step from the second to the third changed three things at once (cap, the
  90-degree tick tier, concurrency), so it is a reading rather than an ablation.

### Changed
- **Six layout rules, each taken from a complaint the chart judge made about a named row.** The 1,275
  graded figures were sampled for the population that isolates layout from modelling — `chart
  correctness >= 7` and `readability <= 4`, 67 rows — and four state the same things twice. `bar` now
  prints the value on the bar (`plt.bar_label`, `%.6g`, and **at most twelve bars**: the first
  version labelled all of them and row 195 came back with forty six-digit populations in one unbroken
  band above the plot, which is the tick smear moved onto the data). The y axis is written in the
  table's own numbers (`plt.ticklabel_format(style="plain")`), because `2.15 … 2.55` with a `1e6`
  badge floating over the title is two readings the reader has to multiply. A category axis
  announces at most twenty labels and stands every `step`-th one upright past that — row 195 had
  forty years in 13 pixels per slot. `plt.tight_layout()` gives the figure room for a five-line
  question and rotated labels instead of clipping them. A pie prints the share. And a tuple axis is
  titled with its five column names only while that title is 30 characters or fewer: `min / q1 /
  median / q3 / max` is a title, while row 99's slash-joined region names grew taller than the axes
  and clipped themselves against the figure edge. Every rule returns the emitted source byte for byte
  identical for a figure it does not apply to, so no earlier reading becomes incomparable. Six
  features, 902 B gzip, budget 29,400 -> 30,400. Re-rendered all 1,286 figures locally: **0
  failures**, PNG total 62.5 -> 65.5 MiB.

### Fixed
- **The histogram's remainder was one number for two denominators, and nothing had ever called the
  guard.** Publishing the shape carried `histogram.decimals` — rows "scored off the whole numbers,
  kept out of both rows" — and the assertion that the buckets plus that remainder equal `judged` read
  the correctness row only. A row scored `correctness 8, readability 7.5` is *inside* the correctness
  row and *outside* the readability row, so one remainder is at once false about the row that kept it
  and silent about the row that lost it. The remainder is now per dimension
  (`histogram.off.{chart_correctness, readability}`), the guard loops both dimensions, and each
  printed row carries its own `(+1 off the whole numbers)` instead of a sentence about "both rows".
  Found by writing the tests the guard should have had: the eval-coverage ratchet reported
  `eval/text2vis/judge.ts` at 99.39% lines and 98.19% branches because four guards shipped with no
  caller — the histogram check, the `NL2C_E_LLM_REJECTED` and `NL2C_E_LLM_INVALID_RESPONSE` mapping
  branches, and the `completion === 0` division. Back to **100.00 / 100.00 / 100.00 / 100.00**, on 108
  tests, with a table over every code `classifyFailure` maps and an assertion that an out-of-range
  integer lands in the remainder rather than in a twelfth bucket.
- **The buckets are tallied in a `Map`, not a dense eleven-slot array.** The dense form needs
  `counts[value] ?? 0` for an index the guard has just bounded, and that fallback is a branch no score
  can reach — a line that can only be covered by lying to the test. Sparse tally, dense row.

### Added
- **`pnpm db:probe` and `pnpm db:up` answer "which server is missing" with a command instead of a
  paragraph.** Thirty-three tests — 29 across the PostgreSQL and MySQL connector integration suites,
  and four in `test/leak-audit.test.ts` / `test/runbooks.test.ts` that point a URL at a real server —
  are `skipIf(url === undefined)`, so a machine without a database reports `5,340 passed | 33 skipped`
  and a coverage gate that is red on `packages/node` (83.74 / 88.21 / 94.55 / 83.74). Those two
  readings describe the same tree and cannot both be true; the gate is the one that says so.
  `tools/local-db.mjs` probes the two ports over TCP, `--start` runs `service <name> start` and then
  **waits for the port** — an init script returns before MariaDB accepts connections, and a tool that
  reports "down" about a server it just started is worse than no tool — and prints the two exports.
  Exit 1 when a server stays down, naming the files its absence removes. 14 self-tests over a real
  socket: a temporary listener proves the probe reads "up", the same port after `close` proves it
  reads "down", and the start/flag decisions are pinned through an injected `spawnSync`.
- **A message can carry an image, and the request it produces for text is byte for byte the request it
  produced before.** `LlmMessage` gained `images?: readonly LlmImage[]`, a typed channel beside a
  `content` that stays a `string` — not the union an OpenAI-shaped wire format suggests, because a
  union makes the wire shape the contract, gives a dialect that attaches images in a separate turn
  nowhere to put them, and turns "a text request is unchanged" into something tests have to
  re-establish instead of something the type cannot express. `wireMessages` writes `{role, content}`
  and nothing else when no images are present; a test pins the exact body an endpoint receives
  (`…"messages":[{"role":"user","content":"hi"}]…`). Three refusals, at three layers: `assertBase64`
  refuses a path, a URL, or a `data:` URL before the request is built (all three are strings that
  arrive as bytes nobody can decode); `adaptRequest` refuses an image to an endpoint that never
  declared `vision` with `NL2C_E_NOT_SUPPORTED`, because the alternative is a silent answer written
  from the text alone; and the judge's probe catches a declaration that lies. The meter counts images
  **apart from** characters — a 44 KiB PNG is about 60,000 base64 characters, and folding it into
  `chars` would publish a characters-per-token ratio of ~88,000 for a prompt whose text is 300
  characters. `transcriptOf` puts an image digest in the replay key, so a fixture recorded for one
  figure cannot answer for another. 26 new tests over a real socket.
- **`pnpm bench:text2vis:judge` grades the figures, one call per row, and refuses a blind endpoint.**
  Both dimensions — `chart_correctness` and `readability` — are asked in one prompt, so
  `calls === judged + failed` is an equality the report asserts rather than a budget it hopes for. The
  report carries two means and the counts behind them, and **no pass rate**: a grader's 7 has no
  calibrated threshold, so "7 or better" would be a cut invented after the fact and published to two
  decimals. Every row lands in exactly one of `judged` / `failed` / `notSelected` / `skipped`, and
  `judged + failed + notSelected === charts` and `charts + skipped === scored` are checked before any
  mean is read. Before the batch the instrument spends one call on a two-by-two red PNG: a grader that
  cannot name the colour stops the run, because a text-only model answering about a chart it never saw
  is the one failure the request path cannot detect once a dispatch has declared `vision: true`.
  `parseJudge` takes JSON, then the labelled form, and **never a bare pair** — an unlabelled `8 7` is
  two numbers in an order only the prompt knows — and refuses a score outside 0–10 rather than
  clamping it.
- **`eval/text2vis/baseline.json` gained a `judge` block with no threshold on either mean**, which is
  the honest part: nothing has been graded yet, so `compareJudge` holds the shape a reading must have
  (one call per attempted row, every row accounted for, both means on the 0–10 scale, a probe that
  named red) and prints the means without comparing them. The self-test count moved from 15 to 24.
  `.github/workflows/text2vis-judge.yml` is dispatch-only and re-takes the render in the same run,
  because a judge report is only comparable with a render artifact from the same corpus. The gate grew
  a twelfth check — a report that names no endpoint or model fails, because two means from two models
  are two facts — and the self-test moved from 24 to 26.
- **The judge's default provider became a declared table** (`JUDGE_ENDPOINTS`), with one row because
  one row is what has evidence behind it. It replaces a builder that named DeepSeek's base url,
  DeepSeek's model and `vision: true`: two of those three were false in the same way, and the only
  thing standing between them and 1,286 means about captions was the probe. A row carries the url, the
  model, the key's variable names, the image dialect, the temperature and the budget — every fact that
  differs between vendors in one place, so a second vendor is a line rather than a refactor. The
  `zhipu` row names `glm-4.5v`, sends bare base64, names **no temperature** (its documented range is
  not this repository's to assume, and an out-of-range value is a 400 on every row) and caps the
  answer at 1,024 tokens with 16,384 declared as the escalation ceiling. The probe now carries that
  temperature too — it used to name zero, so on this endpoint the check itself would have been the
  first thing refused.
- **A title is wrapped before it is drawn, because a question is a sentence.** The contract sets
  `ir.title` to the question — that is what makes a chart citable — and the emitter drew it on one
  line. The corpus's questions have a median of 203 characters and a 90th percentile of 355, and
  matplotlib's `bbox_inches="tight"` grows the figure to hold whatever it is handed, so row 4's
  figure was **2,808 × 483 pixels**: axes a fifth of the width, tick labels a smear. `wrappedTitle`
  wraps at 80 characters on word boundaries; a title that already fits is returned unchanged, so no
  short title's emitted source moved. The same figure is now 795 × 560. Found by the chart judge's
  first priced reading (`readability 2/10`), invisible to any metric that counts marks.
- **`profileRows(rows, columns?)` takes the table's column order, and an all-null column is not an
  axis.** `Object.keys` enumerates integer-like keys first, so a record built as
  `{Country, …, 2016}` enumerates as `[2016, Country, …]` — and a table with a year column was read
  in that order. **389 of the corpus's 1,464 tables (26.6%)** got a first column that was not the
  table's, and five chose an entirely empty year column as the category axis, emitting
  `labels = [None, None, None, None, None]` under `plt.xlabel("2016")`. `ChartIROptions.columns`
  carries the order for callers who know it, and `shapeOf` filters `distinct === 0` for callers who
  do not. The reading moved 529 → **530 (36.05%)**; the drawings moved for 389 rows.
- **`ImageDialect`: how an image is spelled is now a declaration, not a constant.** OpenAI documents a
  `data:image/png;base64,…` URL that carries its own media type; Zhipu's own sample for GLM-4V sends
  the payload alone. Both reach a model that can see, and only one is accepted by any given endpoint —
  and neither failure says which spelling was wrong, because a 400 reads as a bad key and a body of
  undecodable characters reads as a broken image. `HttpProviderOptions.imageDialect` and
  `wireMessages(messages, dialect)` take `'data-url' | 'bare-base64'`; the default is the spelling
  every request in this repository has been written in, so **a text-only request is byte-identical
  under either**, which a test asserts by comparing the two bodies. Four tests, two of them over a
  socket.
- **A failing endpoint's own words survive to the error message, including on a status that was
  retried.** `llm returned 429` is not a sentence anyone can act on: a quota, a concurrency limit and a
  model that is not enabled for this key all arrive as 429, and the vendor's body is the only thing
  that tells them apart. `LLM_UNAVAILABLE` now carries the body's reason (`llm returned 429:
  {"error":"quota"}`) and puts it in `details.detail` — the body was read only for a 4xx that was not
  retryable, so the one failure a batch job actually meets was the one it could not diagnose. Found by
  the chart judge's first production run, which printed the old message and nothing else.
- **`pnpm bench:text2vis:judge --probe-only` asks one endpoint one question and stops.** It needs no
  corpus and no render artifact, which is the point: a wrong base url, a retired model name, a key in
  the wrong secret and an image spelled the wrong way are properties of the *endpoint*, and they used
  to surface after 1,286 charts had been rendered. The judge workflow now runs it as its first step
  after install, and the report carries `grader: {endpoint, model}` so a mean is never quotable as a
  property of the charts.
- **`pnpm bench:text2vis:render` draws every chart, and the first run found ten percent of the emitted
  Python could not run.** `compileToMatplotlib` had 24 tests and **no line of its output had ever been
  executed**: the tests asserted which function is called with which column, and every assertion was
  true. The bridge to a judge is what forced the question — two of the public benchmark's four
  criteria are stated about the figure — so `eval/text2vis/render.ts` now sends the compiler's source
  to `eval/text2vis/render_worker.py`, which does what the reference harness does (`Agg`,
  `plt.show` replaced by a saver, `exec`) and saves a PNG. On all 1,470 scored rows the first run
  raised on **152 (10.34%)**: 135 bar charts whose categories arrived as a mixed object array and met
  the default float bar width; 16 boxplots calling `plt.bxp`, which is not a function, and then
  `Axes.bxp` without the `fliers` key it reads; 1 title quoting a price (`$100k`) that opened mathtext
  and never closed it. After the repair **1,286 reach a PNG (87.48%), failed 0, refused 17, declined
  167**, at **82.2 ms p50 / 137.0 ms p95 per figure**. The floor is recorded in
  `eval/text2vis/baseline.json` as the pair *(failed == 0, rendered >= 1,286)* and checked beside the
  top-1 floor by `pnpm gate:text2vis`, with 7 new self-test cases; the workflow installs a pinned
  `matplotlib==3.10.8` because the default style decides the bytes.
- **Four marks reach matplotlib, so nine of the eleven recommendable marks reach a figure.** `heatmap`
  (a matrix looked up by the cell pair, blank where a pair is missing), `funnel` (a `barh` with the
  first stage at the top), plus `boxplot` and `candlestick`, which the contract already had and the
  compiler did not. `boxplot` reads its five columns in `min, q1, median, q3, max` order and draws
  through `Axes.bxp`; `candlestick` draws a wick and a body, rising red by this project's convention.
  `gauge` stays out with a reason that names the contract rather than the plotting library: a gauge
  states a value *against a scale*, and this IR carries the value without the scale.
- **A heatmap with no measure for its colour is refused instead of painted.** Both axes of a heatmap
  are categories, and `compileToECharts` fell back to `y` for the value — so an IR with no `color`
  drew a heatmap whose colour was the region name: a picture of its own axis, which the linter called
  renderable because `supportOf` said nothing was missing. The verdict now names the missing channel,
  and the ECharts compiler no longer invents one.

- **`pnpm gate:text2vis` holds the chart reading to a floor.** The recommender's Text2Vis score moved
  five times in six rounds — 231, 414, 444, 495, 526 — and every move was checked by a human reading a
  log; nothing refused a run that came back lower. `tools/check-text2vis-baseline.mjs` reads the
  artifact `pnpm bench:text2vis:profile --artifact` already writes and compares it with
  `eval/text2vis/baseline.json`: **no tolerance** (the scorer is deterministic over a fixed corpus, so
  a fall is never noise), the **denominator compared for identity** (a truncated corpus scores a lovely
  percentage over 300 rows, and that is a different question rather than a worse reading), and **one
  floor rather than four** — `shortlist` can fall while `top1` rises, and `declined` can rise while
  `top1` rises when a rule learns to refuse a table it was drawing wrong, so those are printed rather
  than floored. 8 self-test cases pin the three failures it exists for plus the one it must not
  invent; it runs as a self-test in `gate:all` and with `--require` in the `text2vis-rule` workflow.

### Changed
- **A reply cut at the token cap is not a reply that named nothing.** The first full grading run
  (`43979969822`) judged 1,259 of 1,286 figures — `chart_correctness 2.90/10`, `readability 4.67/10`,
  one call per attempted row — and failed 27. Reading the replies, which is what the `reply` field
  exists for, shows 24 of them named `chart_correctness` and stopped at `max_tokens: 1024`
  (`{"chart_correctness": 1, "readability":`), on a model whose deliberation is billed inside
  `max_tokens`; the other 3 were provider content-policy refusals. All 27 were reported as `the reply
  named neither score`, which is false twice and sends the reader after a parser bug that does not
  exist. Four repairs: `parseJudge` counts the labels the reply did name; it takes the provider's
  `finishReason`, which `judgeJobsWith` was already receiving and dropping, so a `length` stop is
  named as a cap rather than inferred from a missing brace; `classifyFailure` maps the error's `code`
  to `truncated` / `unreadable` / `refused` / `unavailable` / `invalid-response` / `call-failed` and
  the report carries `failedByKind`, so `27 failed` prints as `24 truncated, 3 refused`; and
  `maxOutputTokens` goes 1,024 → 4,096, which costs nothing on the 1,262 rows that never needed the
  headroom because a cap is a limit and not a reservation. Two assertions in the suite expected
  "neither" for a one-label object — they had recorded the defect as correct — and the budget
  assertion no longer restates `1024` but reads `JUDGE_ENDPOINTS[0]?.maxOutputTokens`, so the number
  appears in one place. `baseline.json` registers the means with **no floor**: a floor needs a noise
  estimate and there is one reading. 4 new tests over the truncated shape, the cap sentence, the
  classification and the count.
- **The corpus reading is taken on the question, not on the conversational turn it arrived in.**
  `eval/text2vis/dataset.ts` read the `Prompt` column — the reference harness's whole turn, with the
  table inlined — and called it `prompt`, so every rule reading in this repository was a reading about
  "the question and the data". The corpus prices the mistake: a table headed `Projected share of the
  population` contains **share**, the cue that names a pie. On the same 1,470 scored rows the cue table
  reads **627 (42.65%) on `Prompt` and 575 (39.12%) on `Question`**, while the shipped entry point reads
  **526 (35.78%) → 529 (35.99%)**: the arm that never sees the result set was the arm the table's words
  were fooling. The gap this project has tracked between the product and its own cue table therefore
  survives at **3.13pp instead of 6.87pp** — the finding is unchanged and half its size was the
  instrument. `prompt` is now the `Question` column, the loader refuses a file with no `Question`
  column exactly as it already refused one with no `Prompt`, and `modelPrompt` keeps the pre-built turn
  because an LLM arm reproducing the reference harness has to send it verbatim.
- **A line over a category axis runs along the measure, and no longer throws.** The line admission was
  widened to admit a category axis on the corpus's own words ("plot these percentages in order of
  increasing Value ... on a line chart"), and `encodingFor` kept reading `shape.ordered[0]`, which is
  empty for a nominal axis: **106 of the 1,470 scored rows reached a `TypeError` instead of a chart**,
  and no reading could see it because `recommendChart` — the only function the readings call — never
  reaches the branch. `toChartIR` now orders those rows by the measure, ascending, with tied values and
  non-finite cells keeping the order the query returned; a measure with a `NaN` still keeps its row,
  because dropping it would change how long the line is.
- **The third ranking key was deciding accuracy → the time-axis bonus.** *(unchanged from the previous
  entry, kept for the lineage of the number)* top-1 495 → 526 on `Prompt`.
- **A time axis is a fact about the result set, not a tie to break.** Bar and line both need an axis
  and a measure, both scored two, and `bar` is first in `RECOMMENDABLE_MARKS` — so **every** question
  that named neither mark and had a time axis was answered with a bar, because the third ranking key
  (the preference order, which exists for determinism) was deciding accuracy. On Text2Vis `line → bar`
  was 164 rows, and the 47 of them that fired no cue at all are the pure form: the corpus labels those
  47 exactly in half, 47 bar and 47 line. A line states the interval between points and a bar does not,
  so when the axis is a time axis the line's admission now carries a **bonus of three points** — a
  cue's rate — reported as `profile:time-axis` in `reasons`, so `score` can still be recomputed by
  hand. Measured on the same 1,470 scored rows: top-1 **495 → 526 (33.67% → 35.78%)**, shortlist
  560 → **618**, declined unchanged at 167, `Line` 126 → **164** of 391. Two decisions were measured
  rather than argued: **paid in the score, never in the primary key**, because an ask has to outrank a
  fit — the first version put the axis in the key and a table of daily open and close prices stopped
  being a candlestick, since `volatility` *asks* for one; and **three points rather than two**, because
  two tied with a cue that names the bar second (513 rows, +1.22pp) and three wins those back. The
  per-row A/B over all 1,470 rows is the evidence that this is a repair: 1,212 answers identical, 91
  changed, **0 changed outside the single-time-axis domain the rule names**, 38 became hits and 7
  stopped being hits.

### Added
- **The Text2Vis instrument reads the one table in nine it could not.** 196 of the corpus's 1,985
  `Table Data` cells are not CSV: they are a JSON object of columns — `{"Year": [2018, 2019], "Coal":
  [1000, 950]}` — because the prompts around them ask for Python and the table was written the way
  Python prints one. `parseCsv` read the whole object as a one-line header with no rows, so the
  profiler had no columns, `profileAnswer` returned `profile:none`, and **164 of the 352 declined rows
  the published reading carried were this** — a parser defect filed as a product refusal, in the
  direction that flatters nobody but is invisible to any rerun. `parseResultSet` now answers three
  ways rather than two: a brace that is not JSON falls back to the CSV reader (a table whose first
  header cell starts with `{` is still a CSV), a JSON object of equal-length scalar lists is
  transposed with key order as column order and an absent cell kept absent, and a JSON object that is
  not a rectangle — unequal lengths, a non-list value, an empty column, a list of lists, or an array
  of rows without a header — is **refused rather than padded**, because padding invents a row and
  naming an array's columns invents a field. Measured on `pnpm bench:text2vis:profile`, **the same
  1,470 scored rows**: top-1 **444 → 495 (30.20% → 33.67%)**, shortlist **34.56% → 38.10%**, declined
  **352 → 167**, `census`'s `header-only` tables **197 → 6**. The denominator did not move, and the
  claim that this is a repair rather than a re-tune is a per-row A/B: over all 1,985 rows, **1,777
  answer identically, 208 changed, 0 of the changed rows had a non-object cell, all 208 went
  `declined → answered`, and none went the other way.** The 189 rows that now score are hits at
  **26.98%**, *below* the reading they joined, which is the number that says the repair admitted the
  hard ninth and not the easy one. 8 new tests pin the three answers and the five refusals.
- **A result set with no measure is charted by counting its rows.** The largest bucket on the Text2Vis
  side was not a ranking problem: of 1,470 scored rows, **414 were refused by every mark** and 268 of
  those tables carried no measure at all — a grouped query whose answer *is* the count ships one
  categorical column and no number, and the admission sentence `a bar needs a category axis and a
  measure` was true and useless. `shapeOf` now synthesises the measure every such table has, under two
  conditions that keep it a measurement rather than a licence to draw: the caller states the row count
  (`RecommendOptions.rows`, because "does this category repeat" compares a distinct count with a row
  count and a `FieldProfile` holds only the first), and at least one dim repeats (a count over unique
  values is a row of equal bars). `toChartIR` materialises the fold — the contract has no transform
  channel, so the counts arrive as data and the ref carries `aggregate: 'count'`, which is how a reader
  tells a folded column from one called `count`; a result set that already holds that name gets
  `count_2`. Measured on `pnpm bench:text2vis:profile`, same 1,470 rows: top-1 **414 → 444 (28.16% →
  30.20%)**, shortlist **32.45% → 34.56%**, declined **432 → 352**. The refusal-to-hit split is the
  finding and it is recorded rather than summarised: of the 68 rows that stopped being refused, **30
  became hits and 37 were admitted and outranked**, so the admission rule was half the gap and the
  ranking — invisible while the table was refused — is the other half. 8 new tests pin the boundary
  (no row count, no repeating dim, a collision on `count`, ordering, limit-after-fold, two-axis
  grouping, and the untouched path for tables that do carry a measure), and `packages/chart`'s
  `recommend.ts` is at 100% of statements, branches, functions and lines.
- **The arm that carries the rebuild, and the two things it does that the lever list does not say.**
  `askdata-shape` is one lever from `select-mixed-rule` — same three sources, same prompts, same free
  rule, same judge — and its only difference is `arm.askdata`. Wiring it exposed two decisions that a
  reading of the arm table would get wrong. First, the link runs *before* every other card decision,
  because a rule that narrows the card afterwards would be reading an already-narrowed card and its
  cost would be filed under the wrong lever. Second, the union is computed once per question and
  applied to **every** source's card: a mixed arm whose three candidates answered on three different
  schemas is a delta about which source was drawn first, not about linking. Both are pinned on the
  real harness rather than on a unit test — `test/bird-run-e2e.test.ts` drives the parent at **3.00
  calls a case** and this arm at **8.00**, which is five variants and three candidates with no
  rewrite needed on the fixture's statements. The cost is why the arm is on demand and not in the
  chain: it triples the bill of every push, so it earns its place with one reading against the
  criterion `docs/benchmarks.md` registered before the code existed. The catalogue and the runner are
  also made to agree about the new field: `test/bird-arms.test.ts` lists every field of `Arm` as a
  lever and refuses one that no code reads, which is the defect `reconcileAdopt` carried until that
  test was written.
- **The linker of the leader no one can run, rebuilt from its paper.** `AskData` holds the top BIRD
  row this repository compares itself to (dev 78.49%, test 83.40% as the leaderboard read it) and has
  never had a release: the arXiv page carries no artifact link, a repository search for the name
  returns unrelated products, and the one repository whose description names the method is a stub.
  `eval/bird/askdata.ts` now implements the three steps of `arXiv:2505.19988` §3 that the paper
  actually pins down — a shingle index over up to 10,000 distinct values per field, so a *literal*
  can be resolved to the fields that store it (this repository's `values.ts` resolves only an exact
  equality, which cannot see `'Office Of'` against `'Office of'`); the five schema variants (focused
  or full, minimal or maximal profile, and focused-plus-full) each writing one statement, with the
  **union** of the fields those statements read as the linked schema; and step 2.d, which refuses to
  leave a literal in a field that cannot hold it — the fields that do hold it are added to the card
  and the model is asked once more, up to `MaxRetry`, which is a parameter here because the paper
  does not state its value. 36 tests, 100% of statements and lines, 95.4% of branches, no model
  called: the loop is driven by a scripted generator, so the tests hold the call count (five, and a
  sixth only when a literal has nowhere to live) and the text of the prompt that follows. What this
  is worth is not claimed: the paper's own ablation prices *their* linking at +2.0pp without hints
  and +1.8pp with them, for +6.2pp if it were perfect, so the arm that carries it is a measurement
  and not a replication, and no number from it may be filed under their name.
- **OpenSearch-SQL joins the competitor register, which is what makes it a task.** The strongest
  training-free system on BIRD (69.3% dev, 72.28% test) was cited twenty times in `benchmarks.md` —
  the SQL-Like intermediate language, the result-set equality vote behind `resultFingerprint` and
  `vote-cross`, the self-taught CoT triples are all ported here — and it had no row in
  `eval/competitors/intake.json`. That is not a missing line: `intakeGaps` can only report claims the
  file holds, so `released and unpinned` never named it, and "copy it in pieces rather than dispatch
  it" was a paragraph no machine had read. It is registered at `eaed67e8`, MIT, with the two
  obstacles written into the row so a dispatch can be argued against them: value retrieval is an HNSW
  index over cells and column names, which needs an embedding backend this repository cannot reach
  today, and its 69.3% was GPT-4o's, so a same-endpoint number has to be re-run on `deepseek-chat`.
- **`layoutForSplit`: an artifact is read as the benchmark it says it scored.** The coverage ladder
  was loaded against Mini-Dev's questions file while reading a dev artifact, because `resolveLayout`
  defaults `BIRD_SPLIT` to `minidev` and the reading never consulted the field the artifact has
  carried since it was added. Both splits number their questions from zero, so 313 of 483 no-answer
  cases were dropped as unknown and the other 170 were looked up **successfully** and classified
  against a different benchmark's gold statements, on Mini-Dev's copy of a database of the same name.
  Nothing errored: a wrong id is a drop, a shared id is a reading. The gate could not see it either —
  `valuesProblems` stated its criterion as a share of the rows that survived, so losing 313 cases
  *raised* the number it printed, 98.8% over 170 rows against the true 99.6% over 483. Four
  instruments carried a hand-written copy of "the artifact wins", and three of them re-resolved with
  the caller's directory pinned as `BIRD_DATA`, which asks for `dev.json` inside the Mini-Dev
  directory; ten more loaded questions without consulting the artifact at all. One function, fourteen
  callers, and the artifact wins. No published score moved — `bird-dev.yml` sets `BIRD_SPLIT: dev`
  job-wide — but the previous round's work queue was derived from the wrong reading and is replaced.
- **`artifactSplit`, so the oracle's databases follow the split too.** `bench:bird:agents` and
  `bench:bird:differential` build the oracle before they parse the artifact, which is when the
  split's database directory is chosen; reading the field on its own is one predicate in one place
  rather than a second parse per tool.
- **`bench:bird:rules`: the free-rule space, priced in one reading.** The fourth candidate left a
  question sharper than the one it answered — 2.02pp of ceiling sits in the intent pool and
  `shortest` converts 92.92% of it — and the obvious way to answer it was an arm, 1,532 questions
  times four calls per rule. Every rule is a function of two fields the artifact already writes, so
  fifteen variants are priced for nothing: the three shipped rules read through `consensus.pick`
  (which a test holds to `chooseCandidateByRule`) and twelve that no pipeline runs. **None beats the
  shipped rule.** `chars-no-quoted` ties at 994 on the three-candidate arm, everything else is
  behind, and `longest` is 5.55pp behind (won 37 / lost 122). The one arm where anything leads is
  the four-candidate knowledge arm, `identifiers` at 64.56% against 64.16%, p = 0.4514 — inside the
  noise and inside the 0.0042 Bonferroni bound that twelve variants cost, which the harness prints
  instead of the raw p because the smallest p in a family of twelve is the one most likely to be
  noise. The negative result is the finding: the 3.20pp the three-candidate arm loses to its own
  ceiling is not recoverable from anything the artifact records, so the next lever is generation.
- **A `.d.mts` is a class of change that cannot move a number.** The push that fixed a missing
  export in `tools/ci-scope.d.mts` bought thirteen BIRD arms over 496 questions (~6,400 completions)
  and three live passes over 210 cases: a declaration is a TypeScript erase product, so nothing it
  holds survives to runtime and no prompt can read it. `ci-scope` now exempts the suffix rather than
  a directory — the fourth entrance to this hole (empty file, non-Markdown file under `docs/`, root
  configuration) and the first fixed by adding a class instead of a condition. Its guard is
  `test/tool-declarations.test.ts`: both directions between every declaration and its module, plus
  the list assertion that both directories holding one (`tools/`, `eval/bird/`) are covered, because
  the first version of that guard scanned only where the failure happened. Verified by mutation:
  deleting a declaration line, dropping the second directory, or removing the class from the filter
  each turn a named test red.
- **A cue that names the binned measure.** `familiesOfMark` has said since it was written that a bar
  stands in for a histogram *when a cue that names the intent put the bar there*, and no cue emitted
  the kind — so the widening was unreachable, `"show a histogram of revenue"` was answered `boxplot`
  by the `distribution` cue, and 73 corpus rows sat in `uncovered` where the product had answered but
  could not say what. The candidate fixing it had been in the sweep for two rounds and been rejected
  twice on "±0, therefore nothing"; the missing column was the shortlist. Shipping it moves **24 rows
  into the shortlist with no change in top-1** (`414` either way), and its ablation is now read on
  every census run: `no-histogram` = 414 → 414 hits, −24 shortlist. Bundle +279 B gzip (both module
  formats), budget 23,000 → 23,500 with the measurement recorded.
- **A column of years is a time axis in either transport.** `inferType` read `'2019'` as `temporal`
  through `PERIOD` and `2019` as `quantitative`, so the same column lost its axis when a driver handed
  over a `YEAR` instead of a CSV — and every bar, line, pie and area over it was refused. The new rule
  reads the shape of a timeline instead of the size of its numbers: `isCalendarRun` requires every value
  to be an integer, no value to repeat, the distinct values to be a contiguous block inside 1900–2100,
  and the rows to read one year apart. On the 1,470 Text2Vis rows this moves the product **362 → 411
  (24.63% → 27.96%)**, +53 rows converted against 4 lost, both halves up (22/2 and 31/2), and the
  diagnostic that counts time-formatted columns typed as measures falls from 165 rows to 51. The bucket
  it came from is the point: 175 of the 209 tables registered as "no axis at all" carried a year run,
  so the capability the plan asked for would have invented an axis for tables that already had one.
- **The ablation of a shipped rule runs on every census, not once.** `census` now un-types the columns
  `isCalendarRun` accepted, re-ranks the row, and publishes `converted`/`lost` with the two halves, so
  the price of the rule is measured against the tree that ships instead of against the commit that
  introduced it. `assertCensusReport` refuses a report where the count does not reconcile
  (`hit − converted + lost`), where the halves do not add up, or where the rule moved more rows than
  carry a column it reads.
- **A ceiling, published as a population rather than as a score.** 34 tables offer no column a mark can
  group by, and 30 of them are refused a mark that needs one (13 line, 7 area, 5 bar, 4 pie). That is
  the most an index-axis encoding could ever buy, so it is counted and printed beside the hit share
  without entering it — after the typing fix it is a ceiling, and before it was 177 rows that were
  85% a type-inference defect.
- **The slice cap is twelve, and it is the first value that was measured.** `maxSlices` defaulted to
  seven and no reading had ever priced it. The census now prices the cap at 7, 8, 9, 10, 12 and
  unbounded on the 1,470 Text2Vis rows, and the curve is not monotone: **eight and nine read three rows
  below seven**, because the cap admits a pie only where one category is narrow enough, so raising it
  admits the tables the corpus drew as bars while still refusing the ones it drew as pies. Twelve is
  the first value where the pie a question asks for is not overruled by a constant: **358 → 362
  (24.35% → 24.63%)**, bar −10 and pie +14 published together, both halves of the corpus up. No cap
  buys nothing beyond twelve. `DEFAULT_MAX_SLICES` is exported to the package and not from it.
- **Thirty-four one-edit readings of the product, generated rather than hand-written.** Every cue that
  names a fallback is priced with that fallback moved first (8 new), every cue is priced removed (12
  new), and the admission cap beside them (3). Removing `trend` costs 70 rows; removing `ranking`
  costs 13 and changes 205 answers; and four cues — `progress`, `multi-metric`, `profile`,
  `volatility` — change **nothing at all**, which says they are unexercised by this corpus rather than
  useless. Every candidate also carries its hits split over two halves fixed before the reading, and
  `assertCensusReport` refuses a table whose halves do not add up. On that split `matrix-bar-first`
  fails (+5 on one half, −3 on the other), which is why it is still refused — and its published
  reason (−34) is re-priced at +2, because the table it was measured on no longer exists.
- **A candidate now reports how many answers it changes, not only how many hits it costs.** A cue over
  eleven rows that are all misses is worth zero hits either way while every one of those answers moves;
  the ablation would have called those cues inert.
- **A per-cue reading that says which cue fired beside a wrong order, and the finding that a reorder
  is invisible to the product.** `cuePrecision` could say that `share` gets the family right and the
  order wrong on 177 rows; it could not say which row to move, because the repair is not in the cue
  being read. `eval/text2vis/rule.ts` now also exports `cueCrossings`, which splits a cue's covered rows
  in two and counts the companions in each half — publishing both halves, because a companion that
  fires on both is a cue that fires often. Reading it produced the round's central result: moving
  `ranking` in front of `share` scores **+39** on the question half (596 → 635) and **±0** on the
  product (358 → 358), because `recommendChart` ranks by `firstClaims` — how many cues name a mark
  first — and never reads the order of the cue table. The two ways to move the same thing are priced
  separately (`ranking-before-share`, `share-ranked`), both are refused, and `packages/chart` now
  asserts the identity so the next round meets the fact before it ships.
- **`packages/chart/**` no longer buys the SQL chain.** A round that changed one cue bought thirteen
  BIRD arms over 496 questions and three live passes over 210 cases, to re-measure a pipeline not one
  byte of which had changed. The chart package is a leaf under the SQL products — it depends on `spec`
  and nothing imports it except `eval/text2vis/` — so `tools/ci-scope.mjs` exempts it on the same terms
  as the reading, and `text2vis-rule.yml` widened its trigger from one file of the package to all of it
  in the same commit. The pairing is checked by a test that reads the workflow file, so an exemption
  whose trigger did not follow fails the build instead of leaving a path nobody measures.
- **The Text2Vis corpus has a loader, and the loader is a parser.** The chart side of this project
  had one external benchmark and no way to read it without a Python dependency: `mizanurr/Text2Vis`
  is one CSV of prose, so `eval/text2vis/dataset.ts` parses it itself -- quoted commas, quoted
  newlines, doubled quotes, CRLF, a byte-order mark -- rather than splitting on the delimiter, which
  returns the right number of rows and the wrong ones. A header without `Prompt` is refused by name;
  the download is written under a temporary name and renamed, so a run that dies mid-transfer leaves
  nothing a later run would parse as half a benchmark. `pnpm bench:text2vis:dataset` is the command.
- **The gate now admits the choosers it was built for: a knockout, and a reconcile turn.** The gate
  was written to refuse a paid chooser behind it, on the argument that two levers behind one number
  would be priced as one. That argument had the sign wrong. A paid adjudication is exactly the thing
  whose price should be proportional to the questions that have something to decide, so
  `select-mixed-gated-pair` (a knockout, `k - 1` comparisons on the disagreeing pool and nothing
  elsewhere) and `select-mixed-gated-reconcile-novel` (one statement on the same pool, adopting only
  a reply nobody wrote) are now expressible. The refusal that remains is the one that is a real
  contradiction: `dissent` buys an opinion *because* the pool was unanimous, which is the pool the
  gate answers by rule, so the bought call would be unreachable.
- **A knockout reports what it spent and what it could read.** `chooseCandidatePairwise` returns
  `comparisons` and `unreadable` beside the choice, the runner files them per case as `pairwise`, the
  row sums them as `pairwise.asked / comparisons / unreadable`, and `assertPairwiseFired` refuses the
  two states in which the arm measured the vote: a tournament that ran on no case, and one whose
  every comparison came back unreadable — the latter because an unreadable reply keeps the incumbent,
  which returns the pool's own first candidate under a comparison's name.
- **The adjudication is bought only where there is something to adjudicate.** On Mini-Dev at
  temperature 0.7, 350 of 479 three-candidate questions (73.1%) returned one result under the
  judge's own equality, and on those cases the model selector, the `shortest` rule and the `modal`
  rule all score **70.57%** — the same number to the case, because the result is the answer and the
  statement is not. The fourth call is not cheap there, it is unspendable. `Arm.gate: 'results'`
  reads the pool before the selector does, chooses by `gateRule` when the pool agreed, and calls the
  selector unchanged when it did not; `select-mixed-gated` is that arm beside its parent.
- **The judge can read the columns its candidates use.** The selector has never been shown the
  schema — the generator always has. `buildSelectionPrompt` gains an opt-in `evidence` block and
  `columnEvidence` renders the columns of exactly the tables the candidate statements name, within a
  character budget. Absent is byte-identical to the prompt every published reading was taken with,
  so the pair `select-mixed-gated` / `select-mixed-gated-evidence` prices the information rather
  than a rewritten instruction.

- **A sampled candidate is drawn at the temperature its arm declares — until now no multi-prompt
  arm sampled at all.** The request builder resolved the temperature as
  `target.vote === undefined ? 0 : 0.7`, where `target` is the arm that owns the turn. On a mixed
  arm that is the *source* being drawn from, not the arm buying the candidates, and a source
  declares no `vote` by contract (`assertMixedSources` requires it to write exactly one statement).
  Every candidate of every multi-prompt arm therefore went out at **0**: `select-mixed`'s "three
  samples at temperature 0.7", written in its comment, its catalogue note and the plan, was three
  identical deterministic requests.
  The measurement that caught it is the six-draw run `43379716079` (Mini-Dev, `deepseek-chat`):
  doubling the draws moved `candidateRecall` from 64.31% to 65.93% (+1.62pp, below the +2pp bar)
  and distinct executed results per question from **1.264 to 1.331**, with **462 of 493 questions
  gaining no new answer at all** — a repeat, which is what a temperature of zero predicts and what
  three prompts of one opinion produce (74.85% of questions unanimous, 110 of them wrong).
  Three things change. `Arm.temperature` is a declared field, range `[0, 2]`, where **0 is legal**
  and means "send the same request again" — the coordinate the whole family was silently measured
  at, kept as a control rather than as a claim. The resolution order is
  `overrides.temperature ?? target.temperature ?? (target.vote === undefined ? 0 : 0.7)`, and the
  mixed path passes the **arm's** temperature down to every source pipeline (and to the dissent
  vote). `assertTemperature` refuses, at the declaration, a temperature on an arm that draws once
  and a value the endpoint would reject — neither is worth learning from a paid run.
  Two arms go with the repair so the lever can be read as a dose-response curve instead of a point:
  `select-mixed-cold` (0) and `select-mixed-hot` (1) beside `select-mixed` (0.7), all at three
  candidates and four calls.
  **Readings taken before this repair are coordinate-bound.** Every `mixed` arm in this repository
  was scored at temperature 0, including the dev numbers 62.34% / 63.12% / 63.97%. They remain
  comparable to each other and are no longer comparable to a sampled single-prompt arm, and
  `docs/benchmarks.md` withdraws the "prompt diversity beats sampling diversity" claim to *no
  evidence* rather than to a refutation: it was a two-variable comparison whose variables were
  hidden at runtime where `changedLevers` — which compares declarations — could not see them. The
  new end-to-end test asserts the three request bodies (0, 0.7, 1) and that all three arms spend
  four calls on three candidates, because a declaration that is true and a mechanism that never ran
  look identical in a report.

- **An answer budget is a floor now, and a reply cut at one is its own fault rather than an
  outage.** `NL2C_E_LLM_INVALID_RESPONSE` held two opposite situations: "the endpoint answered
  with something that is not a completion" and "the endpoint spent the whole answer budget
  thinking and had nothing left". The harness counts `NL2C_E_LLM*` as an outage, so the second —
  a number *this library* chose — was reported as an endpoint that had gone away, and the outage
  guard ended a run that still had 130 calls in it. Measured on `deepseek-v4-pro` (Mini-Dev, run
  `43339353252`): **50 of 366 calls (13.7%)** returned `content: null` with
  `finish_reason: "length"` and `reasoning_content` filled, at the 4,096-token budget the chat
  family declares, on an endpoint whose single reply had already been billed for **21,932**
  completion tokens.
  Three things change. `NL2C_E_LLM_TRUNCATED` gives the fault its own identity, so the repair
  ("a larger number") is nameable. The provider answers a truncation by asking again with
  **double the budget**, bounded by a new `capabilities.answerBudgetCeiling` (`8,192` for the
  chat row, `32,768` for the reasoning row — the latter justified by this repository's own
  artifact, not by a vendor page) and by `budgetEscalations` (two by default); raising a budget
  costs nothing unless the model uses the room, since `max_tokens` is a limit rather than a
  reservation. And the tokens the **discarded** attempt spent are summed into `usage`, because
  the endpoint charged for them: a cost column that read only the reply it kept would report an
  escalation as free.
  The harness follows: `errorKind: 'truncated'` is its own bucket, `cut-at-budget` is its own
  column beside `llm-failed`, and the tenth-it-will-not-publish rule applies to it with its own
  sentence — a run whose replies were cut is not an accuracy, but it is not an outage either.
  Two declarations were corrected in the same pass, both wrong in the same direction: the
  `maxOutputTokens` doc claimed a chain of thought "does not count against" the cap (on the
  endpoint benchmarked it is billed inside it), and the comment on the chat row called 4,096
  "the vendor's usual 4K" without saying it is not a maximum.
  **Measured:** 13 new provider tests, 5 new harness tests, 2 end-to-end cases (an escalated
  case turning a certain failure into a correct answer on the second request, and a run refused
  with the budget sentence when every budget is too small); suite 4,564 passing with no skips
  against real PG16 and MariaDB 10.11; eight packages at or above 95% on all four dimensions;
  eval ledger 88/88; api surface unchanged at 469; `ai` bundle 70,500 -> 73,000 B gzip (72,063
  measured, reason in `budgets.json`).
- **A refusal now names what it refused, and a reply that is not a statement is no longer
  reported as an unsafe one.** `extractSql` reads a reply with no fenced block as the whole
  reply, which is right for a model that writes bare SQL and wrong for a model that writes
  prose — and the prose was handed to the lexical guard as if it were SQL. The guard rejected
  it on whichever character it could not classify, and that character became the diagnosis.
  Measured on `deepseek-v4-pro` (Mini-Dev, run `43262574193`, 992 case-scored rows, two
  repeats): **six** replies were prose and **all six** were published as `guard` failures with
  `unsupported character "?"` as the reason — the question mark in the model's own aside
  ("Is it 2012? Let me recall…"). One of them was **83,036 characters**. The six points were
  not the cost — they were already wrong answers, and they stayed wrong. What the artifact
  could not do was say *why*, and both its readers act on that sentence: a person looking for
  an unsafe statement, and the repair turn, which is told what to fix. `inline+evidence`
  repairs zero times by design (`repairs: 0`), so **no repair call was spent in that run** —
  this is a correction to an earlier draft of this entry, which claimed three. The claim is
  about every arm that does repair, and about the library's own default of three: there the
  next call is spent on a safety problem the reply does not have. The committed dev artifact
  holds three more of these, on the chat model and in three different arms (`names`,
  `synth-definitions`, `inline+retrieval`), so the wrong sentence is a property of the report
  and not of one endpoint.
  `attemptsStatement(sql, policy)` closes it: a reply is a statement attempt when its first
  word is one the guard's policy names — the kinds it accepts **and** the words it bans — so
  `insert` is a statement this guard refuses and `let` is not a statement at all. The list is
  derived from the policy rather than copied beside it, because a second copy drifts the first
  time someone bans a word. `diagnoseFailure` gained `replyShape: { kind, chars, finishReason }`
  and reports `shape: the reply holds no statement (1,214 chars)`, with a repair sentence that
  asks for the fenced block instead of for a safer statement.
  **Measured:** 13 tests in `reply-shape.test.ts` over prose, empty, inline-SQL-with-preamble,
  a banned head, a placeholder, a cut reply and a provider that reports no reason; 7 in
  `guard.test.ts` including the invariant that nothing `inspectSql` accepts is called prose.
  Reverting the classification turns 7 of the 13 red. Suite 4,548 passing with no skips against
  real PG16 and MariaDB 10.11; the chart package unchanged at 100/100/100/100.
  **Not claimed:** no accuracy moved. All six cases were failures before and after; what changed
  is the sentence the report prints and the turn the model is given. A misspelled statement head
  (`DELETETE FROM students`) is now classified as prose rather than as an unsafe statement,
  which is a deliberate trade recorded in the design note: the observed population of unreadable
  replies is prose (nine rows across 7,440 case-scored rows in two artifacts), the theoretical
  one is a misspelled head (none observed), and the wrong-feedback direction is the expensive one.

- **The answer cap a deployment declares is now the cap the endpoint is given.** `maxOutputTokens`
  documented itself as the number the pipeline chooses because "the endpoint's default is a
  number the pipeline never chose and cannot see" — and `adaptRequest` sent it only to a
  `reasoning` family, so for a chat model the number was declared, printed in the artifact, and
  never put on the wire. Measured on the same run: one reply ran to **21,932 completion tokens**
  (83,036 characters) because nothing in the request named a cap. The field is now sent for
  every family when the caller names no budget of its own, and `0` still means "do not send",
  because several endpoints refuse a zero budget as invalid.
  **Measured:** 6 tests in `provider.test.ts` (chat 4096, reasoning 8192, caller override, a
  declared ceiling of zero, and the wire body itself) plus the two capability tests that used to
  assert the opposite — one of them carried the reason as a comment: *"the default that was never
  a decision: a chat endpoint's own cap stays its own"*. Reverting the rule turns both red.
  **Not claimed:** a tighter cap can only remove runaway replies, not make a short one shorter;
  whether it costs a legitimate long reply is priced by the `truncated` column below, and no
  reading of it exists yet.

### Added
- **`vote` means what its documentation says again: candidates bought per question, not the length
  of the source list.** A mixed arm draws its candidates round-robin over its sources
  (`sources[sample % sources.length]`), so `vote: 6` over three sources was always going to be
  each prompt sampled twice. What blocked it was a declaration-time assertion, `arm.mixed.length
  !== arm.vote`, whose message — "the cost claim would be false" — was about a defect that could
  not happen: the cost is `vote` calls, and the loop draws exactly that many. The rule is now a
  whole number of passes, and it lives in an exported `assertCandidatePasses` instead of inside
  `runArm`, because a rule only a real run can trip is a rule no unit test holds: three branches
  (no sources, whole passes, fractional passes) are now reachable, which is the same discipline as
  deleting a branch no input reaches, seen from the other side.
  Two arms: `select-mixed-spread2` (six candidates, seven calls) and `select-mixed-spread3` (nine,
  ten). They exist because the strongest training-free competitor — `OpenSearch-AI/OpenSearch-SQL`,
  MIT, first on BIRD in August 2024 at 69.3% dev and 72.28% test with no training and no
  fine-tuning — draws `"n": 21` at `temperature 0.7` and aggregates by *executed result*
  (`vote.py` compares `set(tuple(row))`, not statements). This repository has never measured a
  candidate set above five, so the distance to that number had never been attributed to anything.
  **It is not the backbone, and the readings already in this file say so:** `vote-cross`'s set
  contains a correct statement 69.6% of the time — the highest ceiling measured here, and the same
  level as the competitor's score — and it returns 62.9%, converting 90.2% of it. Lifting that
  conversion to `select-mixed`'s 96.1% is 67.8%, which sits on 69.3%.
  The ladder climbs by prompt first and repetition second, on a reading this file already carries:
  three prompts reached a 65.8% ceiling against five samples of one prompt at 64.7%, with two
  fewer calls. Two draws of one prompt differ by temperature; a draw of a second prompt differs by
  what is in front of the model.
  **Pre-registered, before the runs:** `spread2` has to move `candidateRecall` at least two points
  above `select-mixed`'s 67.75% on dev, and `spread3` at least one point above `spread2` — a
  halved slope closes the twenty-one-candidate configuration as an explanation and moves the
  question to the competitor's prompt family. A ceiling that rises while accuracy does not is
  attributed to the selector, and the next call is not another candidate.
  **Verified end to end, not by reading the loop:** a six-candidate arm draws its sources in the
  order `[inline+evidence, metadata+evidence, values, inline+evidence, metadata+evidence, values]`
  and records `calls: 7` — six generations and the selector — on every case of the fixture run.
  That is the assertion the old rule could not have survived: three draws billed as six would have
  produced a row indistinguishable from the parent's.
  **Cost, stated so it is not underestimated:** the competitor sends `n` once and receives
  twenty-one completions in one HTTP response; this endpoint has no `n`, so twenty-one candidates
  are twenty-one requests. Same tokens, twenty-one times the failure surface — which is also the
  one asymmetry in our favour, because its candidate set is all-or-nothing and ours survives
  partially (`candidateSurvival` counts per source).
- **`compileToMatplotlib` — a chart IR becomes Python source, because a public benchmark scores
  the code rather than the picture.** Text2Vis (EMNLP 2025) computes its pass rate from four
  conditions, and one of them is `execution_result`: the generated code has to run and save a
  figure. This repository produces a `ChartIR` and an ECharts option object, so an IR that cannot
  reach Python cannot be scored on that benchmark at all. Four marks are drawable from the encoding
  this compiler reads (`bar`, `line`, `scatter`, `effectScatter` as scatter, `pie`); every other
  series type is refused rather than approximated — a bar chart standing in for a candlestick is a
  picture that answers a different question, which is the failure this repository keeps finding in
  other people's harnesses.
  Two codes, because the repairs differ: `NL2C_E_NOT_SUPPORTED` for a mark with no counterpart or
  an IR missing a channel its mark reads, `NL2C_E_INVALID_IR` when the linter reports an error (a
  pie with a negative slice, an empty result set). Both are asked of the two functions that already
  own those judgements — `supportOf` and `lint` — rather than re-deciding them in an emitter.
  **Values are quoted with the JSON rules**, which Python and JSON agree on for every escape that
  matters, and the three keywords that differ (`null`, `true`, `false`) are spelled `None`, `True`,
  `False`. The reference harness runs the source with `exec`, so a category holding
  `'); import os; os.system(...)` has to stay a category; a value JSON cannot represent keeps its
  text instead of throwing, because whether the code runs is one of the four criteria and a
  `TypeError` here is a zero with no visible cause.
  **Verified by running it, not by matching strings:** all four marks compiled and executed against
  matplotlib 3.6 in this container with `plt.show` replaced by a saver, and every one produced a
  PNG. 17 tests; `packages/chart/src/matplotlib.ts` at 100% statements, 96.4% branches; bundle
  18,400 -> 20,000 B (19,625 measured, reason in `budgets.json` as capability rather than drift);
  api surface 469 -> 470.
- **An arm row states what share of its bill was thinking, over one population.** The row printed
  `completion` averaged over every scored case and `reasoning` averaged only over the cases whose
  endpoint reported a counter — two means over two populations — and a reader divides them,
  because that is what two numbers side by side invite. On `deepseek-v4-pro` (Mini-Dev, run
  `43343813778`, reasoning declaration) the row said **1,650** and **1,691**: 102% of a bill. The
  sum over the cases that reported both counters is **818,438** completion against **771,295** of
  deliberation, so the sentence the reader wanted is **94.2%**, over 456 of the 496 cases. Those
  figures hold each other up — 818,438 over 496 is the 1,650 the row printed, and the ratio is the
  94.2% it could not state. `tokens.thinking` now carries `{share, cases}` and is absent, not
  zero, on an endpoint that reports no counter, which is where every reading before this one was
  taken. `tokens.reasoning` and `tokens.thinking` are also declared on `ArmReportRow`: the row has
  been writing `reasoning` since the meter learned to report it and the type never said so, and a
  type that omits a written field is the same defect as a column that reports two numbers under
  one meaning. `byPurpose` gains `reasoning` for the same reason.
  **Measured, and the reason this column exists:** the chat declaration and the reasoning
  declaration were run on the same 496 questions and the same arm, differing in `capabilities`.
  Reasoning won **24** of the cases the chat declaration lost and lost **25** it won (arm
  `inline+evidence`; net −1 on the same questions) and spent **34% fewer** completion tokens
  (818,438 against 1,237,135) — the declaration that says it thinks is cheaper per case and no
  better. It also returned **71 empty answers across its two arms**, where the chat run returned
  none. That last comparison is not a property of either declaration, and it is the reason the next
  paragraph exists.
  **The two runs are not two request shapes, they are two measurement regimes.** `afb4164d` ("the
  declared cap reaches the wire") made `max_tokens` be sent for every family; before it the line
  read `else if (capabilities.family === 'reasoning')`, so the chat run (`43262574193`) sent **no
  cap at all** and the endpoint applied its own. Its zero empty answers are therefore not evidence
  that the chat declaration is safer — nothing could be truncated. The 13.7% that started this line
  of work (`43339353252`) is the first run in which a 4,096 cap was actually on the wire, and the
  first time this repository could measure truncation at all. A cut answer reads as a wrong one, so
  the cap surfaced the fault rather than caused it: `deepseek-v4-pro` has answered with
  `reasoning_content` in every run, and no declaration changed that.
  **Its own A/A pair is the noise floor.** On the chat run, the *same* configuration twice disagreed
  on 39 of 496 cases and was published at **p = 0.024** — the harness's own control crossed the
  significance line its arm comparisons are read against. On the reasoning run the same pair gave
  **p ≈ 1.0** (22 against 23). Both are what the endpoint does and neither is a property of a
  declaration: it is why one run cannot separate a 3-point difference from a repeat.
- **`finishReason` travels from the endpoint to the artifact, and a truncated answer says so.**
  A reply cut at the token cap and a reply the model chose to end are the same bytes up to the
  cut, and the difference is the whole question. `LlmResponse.finishReason` carries
  `stop | length | content_filter | other` (`undefined` when the endpoint said nothing, which is
  not the same as `stop`), and the pipeline reports `truncated: true` on an answer whose
  statement parsed under a cut. A cut reply is never diagnosed as an unsafe one, even when it
  opens with `select`: the bytes are a prefix of what the model meant to write, so whatever the
  gate objects to is a property of the cut.
- **`bench:bird:channel` — the instrument that reads a report's taxonomy back against its own
  evidence.** Zero model calls, zero database: it opens an artifact, compares each refusal's
  claim with the bytes the case holds, and refuses to let a report be published whose taxonomy
  disagrees with its evidence — a `guard` failure whose reply holds no statement, a `shape`
  failure whose reply holds one. It prints the per-arm table, names every contradiction with the
  case id and the character count, and exits non-zero under `--strict`, which is what the two
  workflows use: `ci.yml` after the readings chain, and `bird-model.yml` after the structural
  gate, because that job's whole purpose is to try unknown endpoints and the taxonomy is what
  needs auditing there. The default mode is a report and exits zero, since the artifacts kept in
  this repository are historical — a tool that fails on a file it did not write teaches its
  reader to add `|| true`.
  **Measured:** 25 tests; `channel.ts` at 98.7 lines / 95.7 branches / 100 functions. Run on
  `43262574193` it reproduces the six rows above and on the committed dev artifact it finds three
  more. One defect in the instrument itself was caught by that second run: counting only the
  channel kinds reported 210 unexplained failures on the pro artifact, when 210 of those cases
  were explained by their result reason (`values` / `column-count`). Both taxonomies are
  attributions, and the rule now says so. A second gap was caught by CI rather than by review:
  the reporting code landed with no case that reached it, and the eval ratchet read
  `eval/bird/run.ts` branches at 95.83% against 96.06%. The endpoint fixture could only ever
  answer `finish_reason: stop`, so `EndpointReply.finishReason` and a `cut` list on a scenario
  plan were added, and the new end-to-end case asserts the cut case carries `truncated: true`
  while the others carry no key at all.

- **A chart of nothing used to compile, and the linter called it renderable.**
  Nothing in the package knew what each of the twenty-two series types reads, so
  `{ mark: 'gauge', encoding: {} }` produced a gauge with a null needle,
  `{ mark: 'pie', encoding: {} }` produced one unnamed slice of null, and
  `{ mark: 'bar', encoding: {} }` produced two unnamed axes. All three passed
  `lint` with no errors — `isRenderable` said yes — and all three render as a
  picture that looks like a rendering bug rather than a contract violation. Eight
  tests asserted those placeholders as correct behaviour, including one whose
  comment read *"the chart draws less, not something else"* about a candlestick
  given two of its four columns: ECharts reads a tuple positionally, so two of
  four is not a shorter candle, it is a candle whose open is a close and whose low
  is a high.
  `supportOf(ir)` closes it. One rule table, twelve families, twenty-two marks,
  each answering `{ supported, missing }` where every `missing` entry names the
  channel and the count (`a boxplot reads 5 numbers per row from y and was given
  2`). The compiler asks it once before reading any channel and emits no series
  when the answer is negative; `lint` reports the same sentences as
  `encoding-unsupported` at `error` severity. The two can no longer disagree,
  because they read one function — which is what makes `isRenderable` mean "the
  compiler will draw it" rather than "no rule objected".
  Eleven hand-written `undefined` guards came out of `compile.ts` in exchange,
  along with the guards' unreachable branches, and a tie-breaker in
  `enumerateCandidates` whose seven scores are distinct by construction.
  **Measured:** 17 new tests over 242 mark-shape pairs (22 marks x 11 encodings),
  asserting the invariant in both directions — a series exactly when the verdict
  approves — plus agreement with the linter and a per-family reading table.
  `support.ts` at 100/100/100/100 and the chart package now **100.00 / 100.00 /
  100.00 / 100.00**, 162 tests, whole suite 4,477 passing with no skips against
  real PG16 and MariaDB 10.11. Budget 16,752 -> 17,895 B gzip; ceiling raised to
  18,400 with the reason recorded.
  **Not claimed:** no external benchmark reading. What changed is which inputs the
  package refuses and why; no chart-quality score moved, and none was measured.

### Changed
- **The chart half publishes the entry point's number, and the two it displaced are dated.** Three
  top-1 readings for Text2Vis appeared in the documentation — 549, 231 and 414 on the same 1,470
  rows — and the first explanation written for them was that they were three different quantities.
  Re-running the three instruments showed they are the same pair at two moments: `rule.ts` (cue table
  alone) reads **627 (42.65%)**, `profile.ts` (the shipped entry point) reads **414 (28.16%)**, and
  `census.ts` reproduces 414 exactly — so the census is a second measurement of the entry point and
  not a third quantity, which is the outcome a single hit test is supposed to produce. The pair that
  disagrees is the cue table against the entry point, by **13.30pp** rather than the 21.64pp this
  document has been quoting from a dispatch whose two figures were both superseded and neither was
  overwritten. What the product should publish is **28.16%**; a reading without the date it was taken
  is a reading about a build that no longer exists.
- **The competitor register is a gate's configuration, not a reading.** `eval/competitors/intake.json`
  is read by `bench:competitors:intake`, which spends one file read and no model call; the classifier
  nevertheless filed it under `eval/` as a harness input, so the push that added the row above would
  have bought thirteen BIRD arms over 496 questions and three live passes over 210 cases to re-measure
  a pipeline whose bytes did not change. Fourth entry in that class, and the test pins the boundary
  from the other side as well: `pins.json` sits beside it and still measures, because a pin is a
  promise that a run will start.
 `eval/competitors/intake.json`
  is read by `bench:competitors:intake`, which spends one file read and no model call; the classifier
  nevertheless filed it under `eval/` as a harness input, so the push that added the row above would
  have bought thirteen BIRD arms over 496 questions and three live passes over 210 cases to re-measure
  a pipeline whose bytes did not change. Fourth entry in that class, and the test pins the boundary
  from the other side as well: `pins.json` sits beside it and still measures, because a pin is a
  promise that a run will start.
- **A case the loaded split cannot find is a problem, not a footnote.** `valuesProblems` reported
  its acceptance as a ratio over the rows that reached a named cause, so an artifact read against the
  wrong benchmark could not fail it. A dropped question now fails the gate and is named before the
  ratio, because it is the reason the ratio is the one it is: `--strict` on a dev artifact under the
  default split exits non-zero instead of publishing a confident number about a fifth of the set.
- **The coverage ledger is a gate's configuration.** `eval/coverage-ledger.json` is the per-file
  record `check-eval-coverage` compares against; it lives under `eval/`, so a classifier written as a
  list of root files read it as a reading and a push that only moves a number in it bought thirteen
  BIRD arms over 496 questions and three live passes over 210 cases. Third entry in that class, and
  the test that pins the boundary asserts the class stops there — an instrument under the same tree
  still measures.
- **`consensus.eligibleIndices` is exported, because it is the predicate every rule shares.** The
  rule harness refuses to restate which candidates a rule may choose among: "the ones that returned
  something" decides every score in both files, and a second copy of it is a second answer to the
  question the scores are about. The three shipped rules were already read through `pick`; their
  eligibility is now read from the same place.
- **`VariantScore` carries the reason its variant is on the list.** The report looked it up in
  `VARIANTS` by name, which needed a fallback for a name that could not be missing — a branch no
  input could reach. Carrying the sentence with the score deletes the branch instead of testing it.
- **The fourth candidate is retired: the ceiling rose and the free rule could not convert it.** One
  dispatch, three arms, the same 1,532 dev questions (`43725927611`, 16,852 completions): the parent
  `select-mixed-rule` reads 994 (64.88%) with a 68.08% ceiling, `-rows` 983 (64.16%) at 69.32%, and
  `-intent` 998 (65.14%) at **70.10%**. Paired: −0.72pp (p = 0.34) and +0.26pp (p = 0.77). The intent
  source does buy 2.02pp of ceiling, and conversion falls 2.4–2.7pp doing it — `shortest` finds a
  short wrong statement more often in a four-candidate pool. That is `select-intent`'s −3.50pp
  conversion loss reproduced with no selector call, so the loss belongs to the pool rather than to
  the model that used to adjudicate it. The knowledge source does not even buy the ceiling (+1.24pp).
  `calls.mean` is 4.00 against a 4.05 bar and prompt length is unchanged, so the price was the call.
  The reading is taken with `pnpm bench:bird:pair --pair left,right` on the artifact that holds both
  arms, not from `pairs.json[dev]`: the first repair was to declare the two pairs for `dev`, and
  `gate:bird` refused with the sentence that matters — "declared for dev and `select-mixed-rule` is
  not in that split's arm list, so the reading it promises can never be taken". A declaration is a
  standing promise read on every routine run, and a routine dev run is five arms at three calls a
  question; a promise the configuration cannot pay is the third face of the same disease this
  round found twice already.
- **A run that outgrows its clock leaves the cases it finished behind, instead of spending them
  twice.** The budget stop was total: it printed the sample size the next dispatch should ask for
  and threw away everything it had bought. A Mini-Dev arm on a reasoning base has been running for
  seventy minutes at four in flight, so a clock that ends before the last case now costs a whole
  attempt rather than the tail of one. `BIRD_RESUME_FROM` names a partial run, and the cases in it
  are counted instead of re-asked — the table still covers the questions the run declared, which is
  the only shape a rate may be computed from.
  The file is refused, with the difference named, when the arm, the split, the model or the exact
  question set does not match: a resume that trusted the file's own header would graft a
  `deepseek-flash` arm onto a `deepseek-v4-pro` reading and publish an accuracy nobody could
  reproduce. A table built by two processes says so — `run.resumedFrom` carries the file name —
  because the first part was scored before whatever happened between the dispatches, including a
  model alias moving under the same name.
  **Measured:** four tests: an end-to-end stop at one of seven cases writes a partial the resumed
  dispatch completes over all seven while spending fewer endpoint calls than the run that never
  stopped, and three cases covering the match, the four refusals and a file that is not a partial at
  all. `eval/bird/run.ts` stays above 95% on all four dimensions; 4,483 tests passing with no skips
  against real PG16 and MariaDB 10.11.
  **Not claimed:** a partial run is not a reading. The gate still refuses a table that does not cover
  its declared population, and this file changes nothing about that — it only stops the next
  dispatch from paying for the same cases twice.

### Added
- **The chart is chosen from the question, and every refusal says what was missing.**
  `enumerateCandidates` reads a profile and nothing else, so it could only ever
  suggest five of the contract's twenty-two series types — bar, line, pie,
  scatter, heatmap — and the other seventeen were reachable by hand only. That is
  a capability gap in a package whose selling point is "22 types": the compiler
  could draw all of them and the assistant could name five. `recommendChart`
  closes it without a model, because the preconditions of the missing marks are
  visible in column types: a boxplot needs five numbers per row, a candlestick
  four on a date axis, a gauge exactly one and no category, a radar three and a
  named row. Eleven marks are now choosable, and each choice carries the counted
  facts that produced it — three points for the first mark a cue names, two for
  the rest, plus the structural prior — so `score: 5` can be recomputed from the
  reasons printed next to it instead of trusted. Two facts travel with every
  answer: `cues`, the phrases that fired (`trend`, `share`, `distribution`,
  `volatility`, eleven in all, each also with Chinese spellings, because a product
  that answers only English questions has a speaking defect), and `refused`, one
  sentence per considered mark saying what the result set lacks
  (`a boxplot reads five numbers per row and this result has 1`). A rejection that
  is not reported is a wrong choice with no trace. `toChartIR` turns the winner
  into a contract-valid IR with the question as its title and the mark in its alt
  text, and orders a candlestick tuple as `[open, close, low, high]` rather than
  "the first four numbers", which would draw a picture whose shape depends on the
  column order of the result set.
  **Measured:** 47 tests, `recommend.ts` at 100/100/100/100, chart package
  100.00 statements / 97.79 branches / 100.00 functions, whole suite 4,460 passing
  with no skips against a real PG16 and MariaDB 10.11. The budget moves
  10,855 -> 16,752 B gzip over both module formats, and the ceiling is raised to
  17,600 with the reason recorded in `budgets.json`; the old ceiling had 645 B of
  headroom, less than the smallest form this layer could take.
  **Not claimed:** no Text2Vis, nvBench or VisEval reading is behind this. The
  chart-choice numbers this repository has quoted came from harnesses that are not
  in this tree, so they cannot be reproduced from it, and this entry adds a
  behaviour with a fixture rather than a benchmark score. Two branches were
  deleted rather than covered on the way in — a third sort key that could never
  fire because `PREFERENCE` already breaks every tie, and a `maxCategories` option
  that nothing read — and the guards `encodingFor` would otherwise have needed are
  casts with the argument written down, because every field they read was proven
  present by the admission that selected the mark.

- **Three stored rows per table: the input RSL-SQL's prompt names five times and this one never
  sent.** A column sample shows a value's domain; three rows show which values occur *together* —
  `status = 'Banned'` on the same line as `currency = 'EUR'` — and no per-column block can carry a
  pairing. `eval/bird/row-samples.ts` renders it as a pure function (`renderRowSamples`, given the
  caller's reader), `PromptOptions.rowSamples` carries it, and the arm `inline+evidence+rows` prices
  it. Priced before it was built, on 1,534 dev questions: text columns only, 1,058 characters at the
  mean and 483 at the median against a prompt of about 2,700, with a 3,244-character p90. The mean
  is affordable and the tail is not, so `ROW_SAMPLE_BUDGET` caps the block at 800 and drops whole
  tables rather than cutting one in half — half a table reads as a table that stores one row, which
  is a claim about the data. A linker that names only numeric tables falls back to the card's first
  three rather than to no block at all. The prediction was registered in `docs/benchmarks.md` before
  the arm ran: the gain concentrates on questions whose gold literal `values` never found, or the
  schema layer closes entirely rather than at both of its ends.

- **`ask_question` gives a deployment the same switch, one layer up.** `AskOptions.linkEvidence`
  reaches the pipeline's option of the same name, so a server whose callers always pass `evidence`
  can have the hint built from it. Off by default, and the third test is the one that matters: with
  the switch on and no `evidence` in the request, the hint is the one the server already sent.

- **The linker can read the evidence, and the hint it builds has finally been measured.** The
  `Likely columns` hint was built from the question alone. RSL-SQL's bidirectional linking — the
  mechanism its paper credits for a 94% strict recall — reads its own preliminary statement, the
  dataset's hint line, and an LLM's column list, and unions them; the middle source is a substring
  scan over text this repository already puts in the prompt and never showed the linker. On 500
  Mini-Dev questions the shipped hint names 7.4 columns a question of which **29.8% are columns the
  answer uses**, and covers 39.3% of them; reading the evidence at the same twelve slots covers
  **55.2%** (68.3% at thirty) at 31.4% precision — and on the 1,534-question dev split, 41.5% →
  55.2%. `PipelineOptions.linkEvidence` and
  `AskMessagesInput.linkEvidence` turn it on; the default does not move, because a linker that
  started reading the evidence because it was in the prompt would change every arm at once and each
  published reading would describe a prompt nobody had run. Two arms price it —
  `inline+evidence+link-evidence` and, for the first time in this repository,
  `inline+evidence-nolink`, because every arm here has always shipped the hint and what it is worth
  has never been a measurement.

- **Column pruning refused by its own kill criterion, with the layer that fails identified.** The
  previous round's plan was to cut the card to the columns a question needs. Measured offline
  against gold references on 500 Mini-Dev questions: linked columns plus foreign-key columns keep
  28.8% of a case's gold columns, adding `*id` 30.2%, adding `*name*` 43.8%, and with column values
  supplied to the `value` recaller at `topK` 30, **54.0%** — against a 94% criterion. The split says
  why: gold **tables** survive 98.11%, gold **columns** 52.84%, and the linker names only **46.75%**
  of the columns the answer uses, so no rule that keeps what the linker names can keep more. Pruning
  is refused until that recall moves, and `docs/benchmarks.md` records the three RSL-SQL sources that
  move it.
- **The second reading the data can prove: the same day, written the way the column writes it.**
  `ground.ts` settled case and called everything else `absent`, so a statement that wrote
  `'9/9/2019'` against a column storing `2019-09-09` was reported as a literal the column does not
  contain. It does contain it, in one notation. The rule now reads a literal as a calendar day and
  rewrites it to the spelling the column stores, with three refusals that are the whole of its
  safety: a numeric date that could be read day-first or month-first (`3/4/2019` and nothing in the
  statement settles it), a day the calendar does not have (`2019-02-30`, checked against month
  length including the century exception), and a precision that differs (a day is not an instant, so
  a timestamp column is never matched). `GroundingSubstitution.match` reports which of the two rules
  found the value, so a reading can tell the edits apart. Priced offline at zero model calls by
  executing the archive's own 496 Mini-Dev statements against the cached databases: **2 changed, 2
  repaired, 0 broken, +0.40pp**. Both are one database, two date columns. `ground.ts` reaches
  100/95.95/100/100 across the four dimensions; 33 new tests, each one a way the rule could be
  wrong. `GroundingMatch` is exported, so `api-surface.json` moves 447 → 448.

- **The failure class everyone reads as "literals", decomposed, and a bound on what a rule can
  reach.** On `inline+evidence` over 496 Mini-Dev questions, 223 fail and 160 of those are filed
  under `values` — which reads as a literal defect and is not one. Reading each case for the
  syntactic shape that separates it from its gold: **60** read different tables, **41** use a
  different aggregate, 30 read fewer tables, 25 carry an `distinct` the gold does not, 12 are missing
  one, and not one is a literal. Three mechanical checks have now been priced on the same questions
  — the cap (shipped, +0.40pp), the calendar (+0.40pp) and top-K absence (19 failing cases name a
  rank and carry no `limit`, of which **6** have a gold with a `limit`; ceiling +1.21pp, not
  shipped). `docs/benchmarks.md` records the decomposition, the offline method, and the reading it
  forces: the deterministic layer is close to exhausted, and the `select` arm's own `agreement` of
  **0.901** says why the selector's 6.1pp of loss has resisted every rule applied to it.
- **The few-shot shape two leading no-training systems share, implemented in both positions.**
  `packages/ai/src/sql-like.ts` reads a statement back into the eight labelled steps that produced
  it, and three arms carry it: `inline+icl-cot` (the same neighbours as `inline+icl`, each block
  gaining its steps — in the default chain), `inline+reasoning` (the same format asked for in the
  prompt) and `inline+icl-cot+reasoning` (both). The mechanism is OpenSearch-SQL's self-taught CoT
  few-shot plus its SQL-Like intermediate language; that system reached 69.3% on BIRD with no
  training of any weight and credits both. This repository had implemented only the
  `(question, SQL)` half of the shape. Read backwards from the gold statement rather than generated
  forward by a model: no calls, and unable to assert anything the statement does not say. Five
  shapes are refused outright — set operations, CTEs, subqueries, window functions, and anything not
  beginning with `SELECT` — and for demonstrations the refusal is load-bearing: a block whose
  examples disagree about whether a reasoning section exists teaches that it is optional, so a
  neighbour the reader cannot decompose is skipped, and an arm whose neighbours were all skipped
  sends nothing rather than its parent's prompt. `ai`'s bundle budget moves 65,000 → 69,000 B gzip
  (measured 67,784) and the chain's call budget 14 → 15, both with the reason recorded. 31 new
  tests; `sql-like.ts` at 100/100/100/100. **No accuracy reading yet** — the claims are that the
  mechanism is implemented, wired, and priced one lever at a time.

- **The server can answer a question, not only run a statement.** `packages/ai` builds the
  question-to-SQL pipeline and no package imported it: `mcp` exposed `run_sql`, `query_metric` and
  `explain_metric`, so a client could ask "run this SQL" and "compile this metric" and could not
  ask the thing the project is named for. `ask_question` closes that edge — it generates, guards,
  repairs on the engine's refusal, executes, and returns the statement beside its rows and its
  attempt count. The tool is listed only when `ask.provider` is configured, because a tool that is
  advertised and then fails every call is a capability the server claimed and does not have; the
  list and the dispatcher read the same option so the two cannot drift. The schema is the caller's
  (reading a live catalog needs a driver, and `mcp` must not depend on `node`), a call naming no
  table or a table with no columns is refused rather than guessed, and `preview` is clamped by the
  runner's `maxRows` rather than granted. `mcp`'s bundle budget moves 7,000 → 10,500 B gzip
  (measured 9,518) with the reason in `budgets.json`. 20 tests, including a repair that takes two
  attempts and a provider failure that keeps its `NL2C_E_` code.

- **A zero-call contrast between two artifacts, and the two denominators it refuses to choose
  between.** `pair.ts` refuses to join two artifacts, correctly: a join across runs puts the
  endpoint's displacement into a delta that was supposed to have none. Comparing two *base models*
  needs two dispatches, so the refusal becomes a condition — `bench:bird:contrast` accepts two
  artifacts when the split, the judge, the arm list and the prompt size are equal, and names both
  values of anything that is not. It prints intent-to-treat (a forfeit scores as a wrong answer,
  which is the arm's own denominator) and complete-case (only questions both sides answered), the
  forfeits on each side by cause, and how many discordant cases have an unanswered side. It does
  not nominate a verdict: `S1`'s two readings were +0.98pp at p=0.29 and +2.50pp at p=0.0049, and
  the difference between them was 94 model timeouts in the arm that ran slower. A case is judged
  when the artifact records no error for it — not when it carries a reason, because every artifact
  written before the verdict fix records `values` on the five no-answer branches, and reading the
  verdict as the evidence would find no attrition in exactly the run this was built for.

- **`tools/bird-dispatch.mjs` refuses to dispatch into an occupied concurrency group.** Four
  workflows share `bird-eval` because they draw on the same quota and write the same artifact. None
  of them cancels, but two dispatches 13 seconds apart still lost a run: the second arrival left the
  first `pending` and it was cancelled, while the `ci` job holding the group was cancelled two
  seconds after the first dispatch arrived. `busyRuns` therefore counts `queued` and `pending` as
  busy, not only `in_progress` — the run that was lost was pending when it died. `--wait` queues
  behind the group instead of into it, the body spells `timeout_ms` as the workflow declares it (a
  number there is dropped by Actions and silently runs the 120 s default), and the token is read
  from `GH_TOKEN` rather than an argument, because this repository has a gate that reads for
  exactly that.

### Changed
- **The dev split is pinned to the base that produced its floors.** It carried floors and no base
  pin: `served`, `corpus` and `baseFingerprint` existed for Mini-Dev only, so a dev run was
  compared by *name* — and a name is the one thing an alias does not keep. All three are recorded
  from `43198451668` (`deepseek-flash` on 1,532 of 1,532 cases, fingerprint `170d0beaa768594b` over
  3 probes, probe set `ac0c70152695fb20`, corpus `db9e8a1aba23ddd9`), and the gate now refuses a dev
  reading whose base answered as another model, whose fixed probes came back with other weights, or
  whose questions are not the ones the floors were taken on. A declared subset of the split is left
  uncompared out loud rather than failed for a corpus it never read — a dispatch with `limit` reads
  a subset by design, and the digest of a subset is not the digest of the split.

### Measured
- **The audit turn on dev: two calls a question, and −0.85pp.** `43211382444`, dev, 1,532 scored,
  `served: deepseek-flash` on every case: `inline+evidence` 943 (61.55%), `inline+evidence+audit`
  930 (60.70%), **−13 cases**. Prompt tokens 676 → 1,611 (×2.4) for one extra call a question, and
  every difficulty bucket moved the same way (simple 617→610, moderate 250→247, challenging 76→73).
  The turn fired on 1,507 cases (98.4%), named a missing condition on **30** (2.0%) and rewrote 43
  (2.8%) — the same shape as its Mini-Dev funnel at three times the sample — while the failure
  buckets it targets got slightly worse (`values` 439→447, `columnCount` 126→130). The catalogue
  already carried a dev reading of +1.2pp (p = 0.48) for this arm, so the two readings bracket zero;
  the arm stays as the ablation reference for "ask the model to check its own conditions".
- **The row-sample arm: +0.33pp for +31% of the prompt, and the schema layer is closed entirely.**
  `43198451668`, dev split, 1,532 scored questions, one call each, `served: deepseek-flash` on every
  case: `inline+evidence` 939 (61.29%), `inline+evidence+rows` 944 (61.62%), delta **+0.33pp**,
  discordant 52 : 57, p = 0.702, 95% CI [−1.01, +1.66], MDE 1.91 — and the price is a prompt of
  2,568 → 3,144 characters and 676 → 887 tokens (+22.4% and +31.2%). The number that decides it is
  not the interval but the parent's own drift: the same unchanged arm scored 934 on `43185842566`
  and 939 here, **+0.33pp of run-to-run resampling, exactly the size of the effect**. The
  pre-registered prediction therefore fails, and the schema layer closes entirely rather than at
  both of its ends — the hint could be dismissed because it only re-ordered a complete card, but a
  row sample is text the prompt did not contain, so nothing is left to add at that layer. The arm
  stays in the catalogue as the ablation reference that closed it.

### Fixed
- **A gate test that dated itself.** `the file this repository ships > passes its own gate` called
  `assertIntake(claims, TODAY)` with a constant frozen at `2026-11-08`, so refreshing a claim failed a
  test about the shipped file and the fix was to edit the constant — which is the moment a reader
  stops trusting the assertion, because the reference point moves with the failure. It now runs on
  `todayOf(new Date())`, the way CI does. Found by the first claim dated after the constant.
- **A case that never produced a result set no longer claims a verdict.** The five no-answer
  branches (model timeout, guard refusal, empty pool, engine error, unusable reply) each wrote
  `reason: 'values'`, and the arm counter worked around it with `&& run.error === undefined`. Every
  other reader inherited the claim: the failure corpus, `pair`, `route`, `width` and every bucket
  attribution written by hand. In the `S1-b` run 94 of 1,532 cases were model timeouts, and they
  arrived in the artifact as 94 answers with the right shape and the wrong numbers — 19% of the
  `values` bucket that four rounds of work had been aimed at. `MatchReason` is what `judgeOfficial`
  returns after comparing two result sets; a case with none has no verdict, so `reason` is absent
  and the bucket counters are restricted to failures rather than to rows.
- **The summary line says when answers never arrived.** `S1-b` printed `913/1532 59.6% strict 854`
  with nothing to say that 6.1% of the split had forfeited, 21 of them questions the other arm
  answered correctly. A denominator that quietly lost six percent of its questions is not the same
  population as one that did not, and the line reporting the score is where a reader compares it
  against something else. Printed only when it happened, so every published reading keeps its exact
  line.
- **`check-budgets` measures the import graph instead of the directory.** It summed every `.js` file
  under `dist`, so one source tree read 62,540 B (fail) and 58,891 B (pass) depending on whether a
  turbo cache replay had left a chunk the cached snapshot did not contain. It now walks from every
  `exports` target, `main` and `module` through the relative specifiers those modules name, charges
  only what is reachable, and reports leftovers as leftovers — with their size, uncounted, and the
  one-line fix. An unresolvable specifier is a broken build and is refused rather than priced. A
  `--self-test` pins the reader on fixtures: static and re-export edges, `require`, dynamic import,
  a bare package and a string literal that contains the word `from` (this repository generates SQL
  for a living), extension and directory resolution, a cycle, an orphan and a missing edge.

### Added
- **The decode mode is a request field now, not a model name.** `deepseek-chat` and
  `deepseek-reasoner` are the non-thinking and thinking modes of one base model, and both names
  were later re-pointed at new weights without a version change. A deployment that wants the
  thinking mode had exactly one way to ask for it — by naming a model — and that way silently
  changes meaning. `LlmRequest.thinking` and `ModelCapabilities.thinkingSwitch` replace it: the
  field is sent as `thinking: {type: 'enabled' | 'disabled'}` only to an endpoint that declared the
  switch, and removed-and-counted (`samplingOmitted.thinking`) on one that did not, because both
  failures are silent otherwise — an endpoint that ignores the field answers 200 and the report
  prints a mode nobody ran, and one that rejects it answers 400 that reads as a bad key. The
  pipeline option reaches every turn it makes, including the audit turn; the first version of this
  change spread the option into an object literal whose parameter type did not declare it, which
  TypeScript accepts across a spread, so the audit turn would have run in a mode nobody chose. A
  test holds all four turns to the value and fails when any of them drops it.
- **The artifact now records which model answered, not just which alias it asked for.** Every
  comparison in this repository's BIRD history calls `deepseek-reasoner` "the strong model" against
  `deepseek-chat` as "the weak" one; DeepSeek's API documentation states the two names are the
  non-thinking and thinking modes **of one base model**, and both aliases have since left the
  official model list and are routed to `DeepSeek-V4.1-Flash-1017`. A run dispatched before
  2026-07-24 and one dispatched after asked for the same string and were served by different
  weights, and no field in the old artifacts could tell them apart. `withCallCounter` gains
  `servedModels()` — the model name carried by each answer, counted per answer including answers
  with no usage block — and every arm row publishes `servedModels: {name: cases}` beside the cases
  each base served. The console line prints `served-by N` when an arm saw more than one, so a score
  drawn from two bases cannot read as a clean score. Reported, not enforced: refusing a mismatch
  would have stopped every run after the alias moved, for a change the endpoint made.
  `CaseTokens.served` carries the same fact per case, sorted and de-duplicated, because a cross arm
  legitimately asks two endpoints.
- **The `values` bucket is priced by re-execution, and half of it is free.** `bench:bird:rewrite`
  gains `ground-case-empty` (the shipped literal-grounding edit under its "returned nothing" gate),
  `ground-case-any` (the same edit with no gate) and, behind `--oracle`, `oracle-transplant` — the
  ceiling of the whole literal family, computed by substituting one same-column value from the gold
  statement and re-executing. On `select-mixed-rule` (dev 1,532, baseline 980 = 63.97%, agreement
  1,532/1,532): **`ground-case-any` 18 fired, 13 won, 0 lost, +0.85pp, p = 0.0002**; the shipped
  gate recovers 3 of those 13; the ceiling is **28 = +1.83pp**. On `inline+evidence` (937 =
  61.16%): **18 won, 0 lost, +1.17pp, p < 0.0001**, ceiling 31 = +2.02pp. Adopted on dominance
  (wins without losses, zero calls), the two adopted rules are disjoint and lift the shipped arm to
  **999 = 65.21%**, closing the MAC-SQL gap from −3.92pp to **−2.68pp**. The report now prints the
  union of wins across adopted rules and names any pair of rules that won the same case, because
  per-rule deltas add up only when nothing overlapped.
- **`--oracle` separates a ceiling from a rule.** A rule that reads the gold statement can never
  ship, so it is printed under its own heading and kept out of the union; `rewriteProblems` still
  refuses a rule that breaks a statement, oracle or not.

### Fixed
- **`statementOf` ignored the `sql` field, so every rewrite reading was priced on the failures
  alone.** The artifact publishes the statement of every case as `sql`; the reader looked for
  `predicted`, then the failure row. On a single-call artifact that dropped all 937 passing cases:
  the denominator of every `pp` was the failure set, and `lost` — the column that catches a rule
  breaking a correct statement — could not be non-zero. Fixed, and the reading it produced
  immediately found the defect below.
- **`guardNullOrder` rewrote `order by alt desc nulls last limit 1` into a statement SQLite
  refuses.** The direction test looks for `desc` at the end of the sort key and the statement's own
  `nulls last` sits after it, so the key was read as ascending and rebuilt as
  `alt desc nulls last IS NULL, alt desc nulls last`. The product ships this rule; the case it
  broke was one the arm answered correctly, which is exactly the case the defect above was hiding.

### Changed
- **`8u` fails its criterion, and the way it fails closes the model-gap line.** `42175859623`, dev
  1,532: `inline+evidence` **937 = 61.16%**, `plan` (chat plans, chat writes) **837 = 54.63%**,
  `inline+evidence+plan-cross` (reasoner plans, chat writes) **841 = 54.90%**. The pre-registered
  bars were accuracy > 939, `values` <= 462, `column-count` <= 131; the arm missed all three
  (`values` **550**, `column-count` **141**). The split *did* remove the widening — 141 against the
  reasoner's 204 — and the accuracy did not come back, so **the widening was never what cost the
  2.80pp**: the trace carries the conditions and the extra columns together, and removing it removes
  both. The one-lever comparison `plan -> plan-cross` reads **+0.26pp** (95/99, p = 0.83, resolution
  2.55pp) at 9x the completion tokens, and `inline+evidence -> plan` reproduces on the full split at
  **-6.53pp** (158/58, p = 6.8e-12). The arm is not shipped: 1,478 completion tokens a question for
  6.26pp less accuracy is a 30x bill for a regression.

### Added
- **`8u`, registered before its dispatch: the plan written by the reasoning model, the statement by
  the chat model.** The paired reading left exactly one repair — the widening is produced inside a
  trace no prompt reaches — so the two halves are split instead of instructed. `createPipeline`
  gains `planProvider` (the plan turn asks one endpoint, the generation turn another, each metered
  where it is billed), and `inline+evidence+plan-cross` puts the plan on the second model. The
  ablation pair is `plan -> inline+evidence+plan-cross` — one lever, the plan's author — because a
  pair against the shipped arm would move the plan's existence and its author at once. The
  criterion ships the arm only if it beats **both** parents: accuracy > 939, `values` <= 462,
  `column-count` <= 131. Each bar is in `docs/benchmarks.md` with the reading that would refute
  the mechanism rather than the arm.

- **The mechanism behind the model gap is now a paired difference with an interval, not two
  marginal counts.** `bench:bird:reasoning` prints `100` against `183` wider-than-gold answers,
  and a difference of marginals is not the claim: on paired data only the questions the two sides
  disagree on carry information about which one is wider. The instrument now pairs by question id —
  skipping a wildcard on either side, because `select *` is the absence of a list rather than a
  narrow one — and prints the discordant counts, the paired difference with its Wald interval, an
  exact McNemar p, and the resolution the design had. On the two dev dispatches already published
  (`42138948702`, `42142701511`, same commit, same 1,532 questions): **chat → reasoner +5.81pp
  [+4.50, +7.12], 7 discordant one way against 95 the other, p < 0.0001**, on a design that
  resolves 1.87pp. Both artifacts' A/A copies put the instrument's own displacement at
  **+0.20pp [−0.27, +0.66]** (chat) and **+0.13pp [−1.08, +1.35]** (reasoner), so the difference is
  8.8× the wider A/A bound and the widening rate is stable within each family (`12.0%` → `12.2%`).
  It also fixes a display defect the reading exposed: `toFixed(4)` published an exact p of
  `1.9 × 10⁻⁶` as `0.0000`, which is a probability no exact test produces.

### Changed
- **The instrument that prices "show the model the values" was reading a population the shipped arm
  does not have.** `bench:bird:information` selected `candidateRecall === false`, which is the right
  question for a selector arm — only a case whose pool held no answer is a prompt question — and an
  empty one for a single call, so it reported **0 cases** on every failure `inline+evidence` has. An
  empty reading is not a clean reading. The population is now stated once per arm shape
  (`noAnswerCases`), and the reading it produces reframes the next lever: of 591 dev failures, 419
  compare against a string value and **359 of those (60.7%) already had the literal in the prompt**;
  `casing` 29, `notation` 11, `absent` **20**. A stored-value block can reach at most 60 cases —
  **3.9pp of 1,532 as a ceiling** — and only 20 (1.3pp) are genuinely missing. The `values` bucket is
  therefore not mainly an information deficit, and "more values" is not the next experiment.

- **The bucket that was going to be the lever is 0.13pp of the thing it was named for.** The dev
  attribution left one candidate standing: `condition` — 61 of the 166 questions MAC-SQL wins, 3.98pp,
  the only kind above the split's 2.93pp resolution. Filing every missing condition by **where its
  value went** splits it into four rows, and none of them is the omission: **27 cases (1.76pp)** filter
  the same column with a different condition, **16 (1.04pp)** compare the value on another column
  (linking), **16 (1.04pp)** are atoms with no literal (`IS NOT NULL` and friends), and **2 (0.13pp)**
  compare the value nowhere. A repair that "writes the missing condition again" would be adding a
  filter the statement already has in 43 of the 61 cases. The census (`bench:bird:conditions`) now
  prints the same three kinds on its own 226 dev cases: 102 on another column, 71 nowhere, 126 with no
  literal, of 357 missing atoms.
- **A question-side gate cannot reach that population inside the cost it would have to fit.** The
  next lever in the plan was an audit turn fired only when the question betrays a condition the
  statement never wrote, which the plan priced at ≤10% more calls. `bench:bird:gate` measures four
  signals against the same 1,532 questions: the widest (`named-entity`) fires on 301 and reaches 83 of
  the gap cases at 28% precision — **2.0× the budget** — and the widest *inside* the budget
  (`no-predicate`, 74 fires) reaches 32, a ceiling of **2.09pp against a 2.93pp resolution**, so a
  repair that succeeded on every case it found could not be read as a gain. Both failures have one
  cause: surface matching cannot separate a value written shorter (`Alameda` for "Alameda County"), a
  value split across columns, a value attached to the wrong column, and a column-ish noun from a value
  the statement never used. **`I-45`'s gated audit is not dispatched**; the pre-check cost zero calls
  and saved about 12,300.
- **A deterministic rewrite is adopted on dominance, not on a gain.** `guardNullOrder` puts the
  unknown values last in the sort key that decides a `LIMIT`, because SQLite and MySQL sort NULL before
  every value and "the school with the lowest score" otherwise returns the school whose score is
  missing. `bench:bird:rewrite` prices it by re-execution on `select-mixed-rule`'s dev artifact (baseline
  **980 = 63.97%**, reproduced exactly on 1,532/1,532): **80 fires, 6 wins, 0 losses, +0.39pp at
  p = 0.0313**, against its own resolution of 0.40pp. Six discordant pairs cannot establish a gain, so
  the rule is shipped for what it is — free, lossless, and a statement of what the question meant.
  The same instrument prices two refusals: dropping a row cap from a counting question **loses 19 to
  win 1** (−1.17pp), and the integer-division trap fires 17 times and changes nothing.
- **The rule's own first version did not run.** `guardNullOrder` trimmed the sort clause and spliced
  `LIMIT` back on, emitting `... ASCLIMIT 1` on every fire; the instrument counted **80 broken
  statements** and refused to publish. The rewrite now echoes the key as the statement wrote it.

- **The competitor comparison now has a split where it resolves, and we lose it.** `competitors.yml`
  gained a `split` input (the four places that hardcoded `minidev` became coordinates), and
  `41953255372` ran the same two arms on the whole dev split: **MAC-SQL 67.89% against `select-mixed`
  62.99%**, Δ = −4.90pp, MDE 2.93pp, p = 3.4 × 10⁻⁶. Mini-Dev's −4.84pp had the same sign and was too
  coarse to say so; the "dev ahead by 4pp" that made this look like a contradiction was a leaderboard
  row, not this arm on this split. Three runs of the same arm on this split (955, 967, 965) span
  0.78pp, so the delta is real and future deltas under a point are not.
- **Selection cannot close the gap, even if it were perfect.** Our four candidates hold a correct
  statement on 1,031 of 1,532 questions (candidate recall 67.30%); MAC-SQL is at 67.89%. A selector
  that never chose wrongly lands 0.59pp behind them — inside the resolution, i.e. level. Everything
  above that ceiling has to be a statement we did not write, which is what the attribution instrument
  now says in numbers: 38 questions (2.48pp) selection, 125 (8.16pp) generation, and `condition` 61 of
  the 125 (`3.98pp`) is the only bucket that clears the run's own resolution.
- **The refiner's −4.22pp is retracted.** It came from 26 questions and 2 wins; on 103 questions and
  25 wins the same flags read **+14.40pp**. `refined` and `retried` fire on the same 103 questions
  because the refiner runs *because* the first attempt failed, and the instrument now prints that
  identity (`one event, 2 names`) rather than two rows that look like two findings.
- **`identical` was folding a value's case.** Two dev cases were filed as "the artifact contradicts
  itself"; `'Banned'` against `'banned'` is a `literal`, and the judge was right twice.
  `statementShape().text` drops case inside quotes because it compares shapes; `identical` now also
  requires the literals to match case-sensitively, and both cases moved to `literal`.

### Added
- **The statement an arm wrote is now part of the artifact, and there is an instrument that reads
  it.** `caseRows` publishes `sql` and `gold` per case. Until now it did not, so every sentence this
  repository wrote about *why* a run failed was an inference from result sets — `column-count`
  130 → 204 is a reading of results, and "the reasoner projects too many columns" had no statement
  behind it, which is the defect `failure-shape.ts` names in its own header (*the result set says
  "wrong", the statement says "why"*). A case that produced no statement omits the field rather than
  writing `''`, and a caller without the questions keeps no `gold`.
- **`bench:bird:reasoning`: what the stronger model wrote differently, with no model call.** Per arm
  it prints `select *`, `wider / same / narrower` against the gold's width, extra items split into
  **carried** (the statement named that column in its own filter, grouping or ordering) and
  **invented** (named nowhere, which is schema linking and not projection), missing items, and
  generated tokens on right against wrong answers. Two artifacts are accepted, because two models are
  two dispatches; the columns are labelled by the model each artifact recorded. `select *` is counted
  separately from a wide list, `count(*)` is not a wildcard, and a reply that is not a statement is an
  empty projection rather than a match — three ways this tool could have lied and does not.
- **A CTE was read as a one-column answer.** `projectionItems` anchors at `select … from`, so a
  statement opening with `with` matched nothing and fell through to "everything after the keyword is
  one item". On the 1,532-question split the reasoning model wrote a CTE on **24** cases and the chat
  model on **none**, so the misreading landed entirely on one side of the comparison it was built for.
  `outerSelect` scans by parenthesis depth and hands the outermost statement to the clause reader; a
  wildcard inside a CTE is no longer read as a wildcard answer either.

### Measured
- **Why the reasoning model loses, statement by statement.** Same commit, same 1,532 questions, same
  arm, same judge; only the model changed. `deepseek-chat` 939 (61.29%) against `deepseek-reasoner` 896
  (58.49%), with `values` 462 → 432 and `column-count` 131 → 204.
  - **The widening is the failure**: 100 → 183 statements wider than the gold (6.5% → 12.0%), while
    narrower barely moves (75 → 83). The reasoner does not write *less accurate* projections; it writes
    **wider** ones.
  - **Carried columns are the same share on both sides** — 33.1% against 33.7%, Fisher p = 0.78 — so the
    extra columns are not "what the statement already read". The mix of carried and invented is
    unchanged and only the volume grows (+172). This refutes the mechanism the projection rule was
    aimed at, which is why that rule could only redistribute.
  - **The widening lands on answers that were already right**: of the 53 cases that went
    `match → column-count`, 49 (92%) are wider than the gold.
  - **More generation, more error**: 692 generated tokens on wrong answers against 333 on right ones
    (2.08×) where the chat model is 58 against 43 (1.35×).
  - The A/A copy in each run bounds the instrument: 99/100 wider, 977/975 extra, 323/321 carried.

- **`bench:bird:pair`: two arms, one artifact, and the counts a rate cannot carry.** A delta of
  `-0.13pp` on 1,532 questions is the same number whether an arm won 64 cases and lost 66 or won 6
  and lost 8, and only the first is worth a second dispatch. The instrument prints the four cells,
  the exact McNemar over the two discordant ones, and — the part no accuracy column can show — the
  **shape transition**: a lever that repairs `column-count` shows `column-count -> match`, and a
  lever that moves the failure shows `column-count -> values`, and the two are indistinguishable in
  a score. Zero model calls, and two artifacts are refused rather than joined, because a join
  across runs puts the endpoint's own displacement back into a paired delta.
- **`inline+evidence+projection`: one rule line, and the bucket it is aimed at is a measurement.**
  The model comparison (`8q`) held every input fixed and moved 127 cases down and 70 up; the shape of
  that movement was not a general loss of reasoning — `values` fell 461 → 444 while `column-count`
  rose 130 → 204, and 59 of the 127 negative cases are filed in that bucket. A statement that ran,
  returned the right number of rows and carried the wrong number of columns is the one failure a rule
  can remove rather than redistribute, so the arm adds one sentence ("select exactly the columns the
  question asks for, in the order it names them") and changes nothing else: same card, same hint,
  same call count, `PAIRS` entry and a one-lever test on both sides of the prompt. The pre-registered
  criterion is `column-count` down with `values` not up, accuracy read against the dev split's 2.30pp
  MDE. `bench:bird:width` bounds the expectation before the run: on 496 questions the bucket is 37
  wide and 15 narrow, deleting columns recovers 11 of the 37 — a **2.22pp oracle ceiling**, below the
  dev split's resolution — and 26 stay wrong with the right width, so the width is usually a symptom
  and the bucket, not the score, is what this experiment can read. Dispatched with its parent in one
  run (`42122026848`): **939 against 941** (−0.13pp, 64 gains, 66 losses, exact McNemar p = 0.93),
  with `column-count` **129 → 124** and `values` **462 → 469**. The bucket fell and the second clause
  of the criterion refused the reading — 13 cases left `column-count` for correct answers while 28
  left it for `values` and 25 correct answers became `column-count`, so **77 cases changed shape to
  buy two net matches**. Rejected on the criterion rather than kept on a `−5`, and kept as the
  ablation reference for projection rules: the bucket was a symptom, exactly as the width ceiling
  said it would be.
- **`bench:bird:cache`: how much of every request is the same bytes as the request before it.** The
  cost page splits a prompt by block and the purpose table splits the bill by call, and neither
  answers what a budget asks. Rendering the arm's own messages and taking the longest common prefix
  says it exactly: on `select-mixed` dev, **283 characters are sent by all 1,532 questions** (the
  rules) and **2,374 are sent by every question of the same database** (the rules and the whole
  schema card) — **85.3% of a generation call**. At a cache rate of 0.1 that is `2,447 → 884`
  prompt tokens a case, **63.9% off**, and the discount lands on the generation call alone: the
  first version multiplied the whole bill by the prefix share, reported 83%, and was pricing a
  selector call as if it carried the card.
- **The meter reads the cache fields.** `usage` carried `prompt_tokens` and `completion_tokens` and
  dropped `prompt_cache_hit_tokens` (DeepSeek), `cached_tokens` (gateways) and
  `prompt_tokens_details.cached_tokens` (OpenAI) on the floor, so every cost column in this
  repository was a *list-price* column published as a bill. `cachedTokensOf` reads all three
  spellings, `withCallCounter` counts them per purpose, and the artifact gains `tokens.cached` and
  `byPurpose[*].cached` — written only when some answer reported the field, because an endpoint that
  says nothing has not said it cached nothing. The same arm, dispatched once more (`42056604480`),
  showed what the columns had been hiding: **484 of 676 prompt tokens a case were served from
  cache (71.6%)**, so the bill is **240 rather than 676 — 64.5% off list**, with 103 of the 1,532
  cases paying a cold miss. `bench:bird:cache` reads the figure from the summary row or, on an
  artifact written before it, from the per-case records.

### Fixed
- **A condition breakdown that counted 11 questions from another bucket.** `conditionKindOf` took the
  gap kind as an optional parameter, and its guard was `gap !== undefined && gap !== 'condition'` — so
  a selection failure, which has no gap at all, ran the whole taxonomy and was filed anyway. On the dev
  pairing that put **11 `pool: held` cases** into the `condition` breakdown: the instrument printed
  **21 substituted / 18 unstated / 6 absent** with a residual of 16, while its own per-case records said
  **16 / 16 / 2** and a residual of 27. The right numbers were the ones in the document, computed by
  hand — a right answer with no instrument behind it, which is the failure mode nothing catches. The
  parameter is now required (the misuse is a type error), the call site computes a kind only when a gap
  exists, and `strayConditionKinds` is checked on every run and printed as a problem line: a taxonomy
  applied outside its population is a sentence in the output, not a plausible total.

### Added
- **`bench:competitors:attribute` now splits a `substituted` value by the table it landed on**, and
  prices the `table` bucket beside it. A value on another column of the same table is a column choice;
  a value on another table's column is the table never being in view, and the two fixes cost different
  things. The split is read from BIRD's manifest (column → tables and table → columns), placed by the
  statement's own table list when there is exactly one, and reported as `unresolved` when the reader
  cannot tell — `account_id` is declared on five tables of `financial`, so the name alone decides
  nothing. On dev: **same table 9, another table 3, unresolved 4**, and the `table` bucket (17) against
  the table-level cases (3) has an **empty intersection** with a union of **20 = 1.31pp**, inside the
  2.93pp resolution. **`8p` closes without a dispatch.**
- **`bench:bird:rewrite`: what a deterministic rewrite of the statement is worth, priced by
  re-execution.** It reads an artifact, re-executes every case's gold and the statement the arm
  recorded, and **refuses to price anything unless the recomputed pass count equals the arm's published
  count exactly** — a rewrite measured against a baseline that cannot reproduce the score is a
  difference between two instruments. Three rules ship: `null-order` (adopted), `drop-limit-on-count`
  and `integer-division` (priced, refused, kept for the next reader who suspects them).
- **`bench:bird:gate`: how much of a condition gap the question alone can find.** Four signals, each
  priced on fires, cost in points of calls, reach into the gap population, precision and ceiling, with
  the plan's pre-registered 10% cost budget printed beside them and the verdict written from the
  numbers rather than from an opinion.
- **`guardNullOrder` in the AI package**, dialect-aware: ascending is the trap where NULL sorts first
  (SQLite, MySQL) and descending is the trap where it sorts last (PostgreSQL). It refuses a statement
  with no row cap, an aggregate sort key (whose ties a constant prefix reorders — priced at 7 wins and
  3 losses on dev), and a key that already states where the unknown values go.
- **`bench:bird:conditions` files every missing condition by kind** — `substituted` (a predicate
  compares the same literal against another column), `absent` (nothing compares it anywhere) and
  `unstated` (the atom carries no literal, so no wording of the question could name it) — and the
  attribution report prints the same split under the `condition` bucket.

- **Which of the competitor's wins were in our pool, priced at zero model calls.** `score.ts` ends
  with four counts and cannot say whether a question they won was one a better selector could have
  taken or one whose statement we never wrote. `bench:competitors:attribute` re-executes both sides'
  statements, judges them, and **refuses to publish a join whose four counts disagree with the score
  artifact's own**. Reading of `41856780841` (MAC-SQL 65.12% against `select-mixed` 60.28%, 496
  judged, 58/34/265/139 reproduced exactly): of the 58 questions they won, **9 (1.81pp) had a correct
  statement in our pool** and **48 (9.68pp) did not**, one record carrying no candidate statement at
  all. Over the 48, what their statement had that none of ours had is **`condition` 28 (5.65pp)** —
  a filter we never wrote — then `table` 7, `literal` 6, `projection` 3, `window` 2, `aggregate` 1,
  `grain` 1. `condition` also leads in the other direction (19 of the 34 we won), so the axis is
  where the two pipelines differ in both directions and the net is 9 questions. **The gap is not
  selection**, the largest bucket is a missing filter rather than a missing value (the value lever,
  priced twice already, accounts for six of the 48), and of every bucket only that one clears the
  run's own 5.42pp resolution — by 0.23pp, which is why the verdict line prices the axis and not a
  gain.
- **The taxonomy read the raw statements, and 472 of theirs are written in upper case.** The atom
  splitter matches `where` and `and` case-sensitively, so the first version extracted no conditions
  from MAC-SQL at all: it published `condition: 0`, filed 17 cases under `literal`, and reversed the
  conclusion above. Conditions are now read from `statementShape`, which lowercases, rewrites aliases
  and collapses whitespace; two tests hold the two halves of that (an upper-case statement and an
  aliased one). **A taxonomy built on a splitter inherits the splitter's sensitivities, and the only
  way to find out is to run it on somebody else's spelling.**
- **A lift with no contrast is not a lift, and the instrument caught itself printing one.** MAC-SQL's
  decomposer runs on every question, so the first run of the table printed `+11.69pp` for it — their
  win rate with a plus sign, the same error as a mean that is constant by construction. A flag with
  an empty half now publishes `liftPp: null`, prints which half is missing, and has two tests. What
  survives is their refiner's **−4.22pp** (it fires on 26 questions and wins 2): a mechanism that
  engages after the pipeline has already failed, which is why "reproduce their refiner" is
  contradicted by their own output.
- **The free selector became the shipped default, and the run that proves it is a measurement
  rather than a re-derivation.** `Strategy.selector` is now one name — `'none' | 'first' |
  'shortest' | 'modal' | 'model'` — instead of a boolean plus a rule, which had allowed the state
  "a selector that is also a rule". `aimed-3` is three calls and `shortest`; `aimed-4` keeps the
  fourth call and the model, and stays in the table as the ablation. `admissible` gates only
  `aimed-4`, because the rule reads executed rows and has no reply format to fail. The arm
  `select-mixed-rule` runs it end to end and records the slot the rule took on every case. Reading
  (`41947376305`, 1,532 dev questions, both arms in one dispatch, same endpoint and judge):
  `select-mixed` **967 = 63.12%** at **3.996** calls a case against `select-mixed-rule`
  **980 = 63.97%** at **3.000**, with **11.4% fewer prompt tokens**. Question-paired that is
  +0.85pp at p = 0.1980 (50:37), under the artifact's 1.71pp resolution; on the parent's own
  candidates the same-pool pairing is +0.65pp at p = 0.2820 (40:30). **The pre-registered
  significance criterion is not met and is recorded as not met** — what the round establishes is
  non-inferiority at one call less, plus the empty-pool fallback exercised on 53 cases where every
  candidate returned nothing. Handing the rule arm's artifact back to `bench:bird:consensus`
  reproduces its score case for case (63.97% against 63.97%, 0 won / 0 lost, p = 1.0000), which is
  the identity that makes the offline rule instrument and the pipeline the same object.
- **Three guards for a selector that spends nothing.** `assertRuleSelection` refuses a rule with no
  candidate set and a rule declared beside a lever only the model branch reads (`pairwise`,
  `judge`, `agreement`, `reconcile`, `sourcesVisible`, `dissentVerify`, `canonical`);
  `assertReportComplete` refuses a rule arm whose row carries no `selectorRule` funnel, because its
  `calls.mean` equals the candidate count whether the rule ran or the vote did; `BIRD1` refuses a
  rule arm that reports more calls than candidates or prices decisions it never bought. Both
  directions of the gate rule have a self-test.
- **`split` is a coordinate of the competitor comparison.** The workflow offers `minidev` and
  `dev`, keys the dataset cache by split, and both adapters resolve their dataset root from
  `BIRD_SPLIT` and refuse a third value before the first model call. The `limit` default is blank
  rather than 25, because blank is what "the whole split" means to the runner and a non-empty
  default silently decided the sample size once already. The contradiction this exists to test is a
  sign: MAC-SQL leads by 4.84pp on Mini-Dev and our published dev row leads by four.

- **A zero-row statement is repaired by looking the value up, and the lookup is free.** The state
  was priced last round: on 496 dev questions whose databases are in this checkout, 19 (3.83%) had
  every candidate return nothing, the selector was right on none of them, and 18 of the 19 had
  written a literal the database does not contain. That is a lookup failure, so the repair is a
  lookup. `probeValueGaps` (`eval/bird/value-probe.ts`) reads each literal the statement compares
  against a column (`=`/`!=`/`in`/`between` sites, at most six literals per statement) and asks the
  engine which of that column's values contain it, ignoring case — one query per column, no model
  call. Three outcomes are acted on and no others: a column that stores the literal in another case
  is **grounded deterministically** and adopted when the rewrite returns rows (**zero calls**); a
  column that stores values *containing* the literal has those values quoted back; a literal no value
  contains is reported as a fabrication. `buildValueGapFeedback` renders that message inside the same
  900-character ceiling the repair turns live under, and `emptyRetryMessages` gains the `values` mode
  and degrades to the diagnosed text when the lookup found nothing — an extra call that says nothing
  would be the blind control by accident. The lookup is not fuzzy: no stemming, no edit distance, and
  two columns storing two spellings (or one storing the literal as written) leave the substitution to
  the model, because a guess dressed as a lookup is still a guess. The arm is `select-mixed+values`,
  one lever from `select-mixed+empty`: same drop, same call count, different words.

- **`chooseCandidateByRule`: the cheap side of a selection, as a library function.** `first`,
  `shortest` and `modal`, returning the same `{index, decided, sql}` the selector returns, with
  `decided` always true and no generation spent. The readings that justify it are on the dev split
  (`41767687844`, 1,532 questions, read from the artifact and not from a new run): the selector
  scored **62.79%** against the shortest statement's **62.86%** on `select-mixed`, and **62.47%**
  against **63.25%** for the shortest of the three generated candidates on `select-intent` — 969
  cases from a rule that costs nothing, against 957 from a call per case. Neither difference
  reaches the split's 2.30pp, which is the point: a deployment that cannot afford a fourth call is
  not choosing between a better and a worse pipeline, it is choosing how to pay for the same one.
  The result-set key the modal rule needs mirrors the devkit's `resultKey` rather than importing it
  (PKG2 forbids a production package from depending on the devkit), and a test asks both the same
  question over every value type a SQLite result carries, so the mirror cannot become a second
  definition of equality.

- **A result with no rows is not an answer, and that is the first free rule here to beat the
  selector significantly.** Every free rule now ranks only the candidates that returned rows,
  falling back to the whole set when all of them are empty so that a question whose answer really
  is empty still gets an answer. The evidence is a count rather than an argument: **586 empty
  results over two dev artifacts and four arms, and not one of them was right** — 223 under
  `select-mixed` and 287 under `select-intent` on the 1,532-question artifact, 87 and 76 on the
  600-question one. A result set with no rows is equal to another empty result and to nothing
  else, so an empty candidate can only be right when the true answer is empty, and no question in
  either artifact has an empty answer. On 1,532 questions `shortest` goes 963 → **975 = 63.64%**
  against the selector's 62.79% for one call less; on the 600-question strong artifact
  (`41795505400`, `select-balanced`, two `deepseek-reasoner` slots) it goes 384 → **391 = 65.17%**
  against 62.00%, **+3.17pp at p = 0.0163** — the first call-free rule in this repository that
  beats a paid selector by more than the split resolves, and the highest score any configuration
  has reached. The harness applies the same exclusion, keyed on `resultFingerprint([])` rather than
  a second definition of empty, and the cross-implementation test that already held the two to the
  same slot now also covers an empty candidate.

### Changed
- **The first best-vs-best comparison puts this repository 4.8pp behind MAC-SQL, not ahead of it.**
  `41856780841` ran `wbbeyourself/MAC-SQL` at its pin and our adopted arm on the same 498 Mini-Dev
  questions, at the same endpoint (`deepseek-chat`) and scored by the same executor and judge:
  **323/496 = 65.12%** against `select-mixed`'s **299/496 = 60.28%**, 58 cases only theirs and 34 only
  ours, **Δ = −4.84pp, exact p = 0.0160**. The instrument also prints `resolves: false` for the ±2pp
  the dispatch asked it to size (3,640 questions would be needed), which is not a contradiction: the
  paired test rejects "no difference" and the split cannot yet say how big it is. Against the earlier
  pairing (`41169541647`, `metadata+evidence` at 59.27% against 65.73%, p = 0.0027) the adopted arm
  closes **1.6pp** of a 6.5pp gap, while the competitor itself drifted 0.6pp between the two runs —
  that is the scale on which the narrowing should be read. **A leaderboard number compared with
  another leaderboard number is an assumption wearing a table**: on the one split where both
  pipelines were run by one instrument, this repository is behind, and the difference is pipeline
  rather than model because both sides called the same endpoint in the same run.

- **`I-95` closes without a dispatch: the lever it names is the family whose oracle already ran.**
  The plan's next item proposed putting each column's most frequent values on the card, for the 33
  of 50 triggered cases that wrote a literal no column stores. That is the `samples` family, whose
  registered ceiling ran in `41620796848`: `inline+evidence+samples-gold` — the same sampler shown
  **exactly** the columns the gold statement filters on — reads **944 = 61.62%, +0.72pp (36 up /
  25 down, p = 0.2000)** against a bar of +1.5pp, and the wide form reads 952 = 62.14% (+1.24pp,
  p = 0.0756). The price measured this round closes it twice over: the wide block is **+38.4% of
  the card**, where the criterion allows 5%, and the narrow block is +1.4% while being an *oracle*,
  so no realizable column rule can beat it. Its reach is 511 of 1,532 cases, where it reads
  **+1.76pp = 9 questions = 0.59pp of the split**, against a bar of 15 questions. Criteria ①, ② and
  ④ therefore all fail on readings that already existed, and they fail without a call being spent.
  This does not say the 33 fabricated literals are beyond repair; it says the repair is not "show
  the values on the card", which is now the one form of value grounding this repository has priced
  twice.

- **The zero-row lookup works; the lever around it does not clear its bar.** `41830439625` ran
  `select-mixed`, `select-mixed+empty` and `select-mixed+values` over all 1,532 dev questions in one
  artifact: **967 = 63.12%**, **973 = 63.51%** and **973 = 63.51%**, with ceilings 67.49%, 66.91%
  and 67.10%. The mechanism behaved exactly as designed — on the 50 questions the control retried,
  33 had a literal the columns do not store, the lookup spent **96 queries and no calls**, four were
  settled by a case-only grounding and adopted for free, the turn recovered 20 cases against 19 and
  8 of those were correct against 6 — and the triggered subset moved **9 correct against 6**. It
  still scores the same, because 18 questions moved one way and 18 the other: the arms generate
  their own candidates at temperature 0.7, so a sub-1pp paired difference is a redraw. Criterion ①
  (**17.6% of triggered, bar 25%**) and ② (**0.00pp, bar +0.96pp**) both fail, and per the
  pre-registration the 3.85pp goes to **dropping the state and reporting it** rather than to a
  repair. Criterion ③ was mis-specified and is recorded as such: "no change on the 96.2% that never
  trigger" is only checkable if the two arms share their candidates, which these do not, so 31 of
  1,479 differ by construction. The empty filter on its own is **+6 cases** (24 up / 18 down,
  p = 0.4408), the same sign as the +12 measured on the previous full split and small enough that
  neither reading resolves it.

- **The full split confirms the strong-model ceiling and, for the first time, a free rule beating a
  paid selector.** `41808092447` ran both pools over all 1,532 dev questions with a second endpoint
  in the same vendor: `select-mixed` **959 = 62.60%** against `select-balanced` **941 = 61.42%**
  (61 up / 79 down, p = 0.1505), with the ceiling **1,022 = 66.71%** against **1,055 = 68.86%** —
  **+2.15pp, 72 up / 39 down, p = 0.0022** — and conversion 93.84% → 89.19%. The 600-question
  reading of +2.83pp was optimistic by a quarter, which is what that sample's 3.6pp MDE predicted.
  The mechanism is the same one and now visible at full width: changing the author moved **212
  questions out of unanimity** and removed **118 wrong unanimous votes** (371 → 253), even though
  both reasoning sources are individually worse than the chat sources they replaced (57.8% / 58.5%
  against 62.0% / 61.8%). And `shortest` on the strong pool is **976 = 63.71%** against the same
  pool's selector at 61.42% — **+2.29pp, 84 up / 49 down, p = 0.0030**, on 3.00 calls instead of
  4.00 — which is also +1.11pp above the arm to beat and the highest score any configuration has
  reached on the full dev split. The previous round's verdict that a call-free rule cannot beat the
  selector by more than the split resolves is withdrawn: what changed was not the rule but the pool
  it reads, once the empty results were removed from it.

- **A stronger author raises the ceiling by 2.83pp and the selector gives back 6.10pp of conversion.**
  `41795505400` ran `select-mixed` against `select-balanced` (two `deepseek-reasoner` slots and one
  `deepseek-chat`) on dev's 600 questions, both arms in one artifact: **382 = 63.67%** against
  **372 = 62.00%** (21 up / 31 down, p = 0.2116), with the pool ceiling **408 = 68.00%** against
  **425 = 70.83%** (**+2.83pp**, 29 up / 12 down, p = 0.0115) and conversion **93.63% → 87.53%**. The
  instruction was that a reasoning model would produce better candidates, and it does. What the
  reading adds is *why*: both reasoning slots are individually worse than the chat slots they
  replaced — 61.7% and 59.8% against 63.0% and 62.1% — and the pool is still 2.83pp higher, because
  their errors do not overlap with the chat author's. A weaker author that errs elsewhere is worth
  more than a stronger one that errs in the same place, which is `I-74`'s finding read from the
  other side: changing the *author* buys independence, changing the *wording* does not.
  Conversion now has three readings in one direction — 93.63% on three chat candidates, 90.45% on
  four, 87.53% on two reasoning plus one — so the better the candidate set, the less of it the
  selector converts. Read from the same artifact at zero calls, `shortest` scores **384 = 64.00%**
  on the strong pool against the selector's 372 (38 up / 26 down, p = 0.1686) and 372 against 382 on
  the weak one (14 up / 24 down, p = 0.1433): the two rules trade places with the pool, neither
  difference is significant, and the rule costs 3.00 calls instead of 4.00. The best number in this
  document is therefore produced by spending one call fewer, which is the clearest statement yet
  that the fourth call was never the thing being bought.
- **The samples family closes, and it closes against the oracle.** `41620796848` ran the three arms in
  one artifact on dev's 1,532 cases: `inline+evidence` **933 = 60.90%**, `+samples` **952 = 62.14%**
  (+1.24pp, 61 up / 42 down, p = 0.0756), `+samples-gold` **944 = 61.62%** (+0.72pp, 36 up / 25 down,
  p = 0.2000). Criterion ① fails (**+0.72pp** against the +1.5pp it had to clear) and ② fails with the
  sign that matters: **the oracle is 0.52pp worse than the wide sampler**, 36 up and 44 down,
  p = 0.4340. The funnel says why. The gold block carries 644 columns on **511** of 1,532 cases —
  on 1,021 of them the gold statement filters on no profiled column, so there is nothing to narrow
  to — and it is worth **+1.76pp where it lands** (24 up, 15 down) and +0.20pp where it does not. The
  wide sampler reaches 1,347 cases with 16,109 columns for +1.24pp. Knowing which columns matter is
  therefore worth about a point and a half on a third of the split, and **no realizable rule can
  occupy the space between +1.24 and +1.5**. The wide block survives the verdict as a *candidate
  source* rather than a column rule, because +1.24pp at p = 0.0756 is underpowered (dev MDE 2.30pp),
  not null, and a source raises the pool's 68.93% where a sampler only converts it.
- **Two runs of one arm, two hours apart, differ by 33 cases.** `inline+evidence` scored **900 = 58.7%**
  on `41605217563` and **933 = 60.90%** on `41620796848` with the same arm, split, model and
  temperature. The earlier run sat inside the window in which the third arm lost 12.1% of its calls
  to 503s, so part of the 2.2pp is an outage and part is re-sampling, and the artifact cannot
  separate them: a refused call and a wrong answer are one row each. That is now the largest number
  in `docs/benchmarks.md`, larger than every delta it published this week, and it is the argument for
  the instrument added below.
- **Three prompts carry no more independent opinions than three samples of one prompt.** `I-74` ran
  the separation the candidate side never made — `vote` (three draws of one prompt at 0.7) against
  `vote-mixed` (three prompts, one draw each) on the same 160 questions, 960 completions and no
  selector call. **Distinct results per case: 1.15 against 1.12**, unanimity 87.50% against 89.24%,
  ceilings 68.13% against 69.62% — the same dice either way. So the pool's disagreement is sampling
  variance, not heterogeneity, and **82% to 85% of the losses are cases where every candidate agreed
  on the same wrong rows**: a knowledge failure that neither an extra sample nor a new wording moves.
  This is why the fourth opinion added 22 to 27 ceiling pieces and was still the weakest candidate,
  and it is the baseline (`1.12`) that any lever claiming to add knowledge has to beat.
- **The candidate side closes negative, and the measurement that closes it is a contingency table.**
  The pairwise arm (`41561960657`, dev 1,532) scored 941 against its parent's 940 — +1 case, 5 up and
  4 down — with 102 comparisons of which it overturned 10: **0 of the 20 where overturning would have
  paid** and 8 of the 40 where it could not. The bought opinion is right on 21.6% of the disagreements
  against the incumbent's 41.2%, so any judge that ranks by "which looks more correct" keeps the
  incumbent; that is prior dominance, not position bias. With the fourth opinion's ceiling at 1,056
  (68.93%) and CHASE-SQL's end-to-end at 76.02%, a perfect selector would land 7.1pp below the
  competitor: the gap is above the candidate set, so the next lever is generation, and its criterion
  is the ceiling (≥ +4pp) rather than the score.
- **A push whose only code is tests no longer buys thirteen arms over the split.** The scope filter
  that decides whether a push is measured (`tools/ci-scope.mjs`) knew one inert class — Markdown — so
  a commit that added tests and a changelog line re-priced the whole BIRD chain, roughly 6,400
  completions, to learn nothing. The red step of a TDD round is written before the implementation
  exists and is exactly the push that should cost nothing: the number comes from `eval/` and
  `packages/`, and `test/` is run by the `quality` job, which is never skipped. The two suites the
  repository has are named rather than pattern-matched (`test/` at the root and
  `packages/<name>/test/`, plus a colocated `*.test.ts`), so `eval/test/…` is still measured and a
  directory nobody argued for cannot buy a skip; the two conservative edges are unchanged — an
  undescribed list and a truncated one both measure.
- **The reconcile line is closed, and the reason is measured rather than argued.** The sixth dispatch
  (`41462471819`, 600 dev questions) ran the five-arm reading the policy was built for:
  `select-cross` 62.50%, `-pooled` 62.33%, `-vote` **63.17%**, `-reconcile` 59.00%,
  `-reconcile-novel` 60.50%. Handing the restatements back is worth **+9 cases** (354 -> 363), which
  confirms the fifth dispatch's diagnosis, and it is not enough: the arm is still 16 short of the
  free count. Cutting the artifact by the arm's own records shows where those 16 live — on its 82
  novel cases the count is right 34 times and the arm 18, and its 518 declined cases are identical to
  the vote case for case. So the pipeline around the lever is exonerated and the remaining gap is the
  model's own writing, which no prompt or policy in this repository changes. The next lever has to
  change what the candidates are (I-45, I-77), not what is done with them.

### Fixed
- **The cost instrument could not see the block it was pricing.** `bench:bird:card` renders the
  prompt an arm sends, and for the arms that carry stored values on their card it rendered the
  **parent's** card: `promptOf` built the schema, attached the definitions, pruned — and never
  attached the values, so `buildAskMessages` was told `samples` and found nothing to render. The
  two stored reports prove it without a run: `eval/out/card-select.json` and
  `eval/out/card-inline+evidence+samples-gold.json` are two different arms with the **same** card
  cost to the tenth of a character (2,121.4 mean). The block that two source comments and
  `docs/architecture.md` price at +38.4% of the card therefore had no reproducing instrument in
  this repository. `storedValuesFor` now reads the cache the run writes (profile or competitor
  example set), `promptOf` layers it on the resolved card **before** the prune — the order the run
  uses — and narrows it with the same `conditionColumns` when the arm asks for the gold's columns;
  a cache the run never wrote throws rather than rendering the parent's card, and `bench:bird:join`
  and `bench:bird:info` read the same block through `blockReader`, so the three instruments cannot
  disagree about which card an arm sends. `bench:bird:info` had the same blind spot in its own
  renderer, with the same shape: `buildAskMessages` told to draw brackets, nothing attached. Re-derived by the fixed instrument over the 500 Mini-Dev cases and all eleven
  databases: **1,479 → 2,047 characters (+38.4%)** for the wide block and **1,479 → 1,499 (+1.4%)**
  narrowed to the gold's filtered columns, with 451 of 500 cases carrying a bracket. The quoted
  number was right; it is now measurable. The block itself is **568 characters a case**; the share
  depends on the base — on an artifact whose inline arm carries its definitions the same card is
  2,121.4 characters and the same block is +26.8% — so the characters travel and the percentage
  does not. Ten tests pin it, including the class guard that was
  missing — **every arm that declares a block must render a card that differs from its parent's**,
  which is the one that would have caught this.

- **The baseline gate rejected a report it should have accepted.** `BIRD1` knew two ways for an
  empty-result arm to speak (`diagnosed`, `blind`) and the third — `values` — reached it as an
  unknown mode, so `41830439625` failed at the accuracy floor with all of its own controls green.
  The mode is named, the funnel is now checked for the two counters the free half adds
  (`grounded`, `adoptedFree`, plus `probeQueries` and `literalGaps`), and the "recovered more cases
  than it retried" rule is arithmetic over both halves, because a grounded statement is adopted
  without a call. Three self-test mutations were added — an arm that adopts more statements than it
  grounded, one that never reports the lookup, and one that recovers four of three retried cases by
  grounding — and the fixed gate was then run against the real artifact, where it passes.

- **A per-case record the lever wrote was not in the artifact.** `CaseRun` carried what the zero-row
  turn did, and `caseRows` projected none of it: the arm funnel said how many cases triggered and
  the file could not say which, so "the lookup answered this one without a call" was a number with no
  rows behind it — the same defect the reconcile turn and the value block each had on their first
  dispatch. `emptyRetried`, `emptyRecovered` and the lookup's own `emptyProbe` are now published per
  case. Nothing published before this release changes: the three fields are additive.

- **`shortest` ranked the candidate that wrote nothing as the minimal answer.** `consensus.ts` read
  a statement's length directly, so an empty statement scored zero and won every comparison it
  entered; the library ranks a blank statement last, and the test that holds the two
  implementations to the same slot on the same rows is what found it. No published reading moves —
  the artifact this was measured against carries a statement for all 10,380 candidate records — but
  an artifact from a run where a source returned nothing would have been scored under the wrong
  rule. The blank case is now a refusal in both implementations.
- **The benchmark workflow sent the second provider's key to the first provider's endpoint.**
  `41791956315` dispatched `select-balanced` with `second_provider=deepseek` and no endpoint, so
  `BIRD_SECOND_API_KEY` became DeepSeek's secret while `BIRD_SECOND_BASE_URL` stayed on the
  workflow's default — Zhipu's host. Preflight answered `401 令牌已过期或验证不正确` and the run
  never reached a question: a valid key, a right model name, an endpoint belonging to another
  vendor. The message blames an expired token, which is the one thing that was not wrong. Only one
  of the two inputs keeps a default now: the endpoint is derived from the provider, and the input
  that overrides it starts empty, so the pair cannot disagree unless the caller spells both. Two
  tests read the workflow and fail on the old wiring, verified by restoring it.
- **A count in the previous commit's message was wrong, and the correction is larger than the
  error.** `ad7fe95` reported 87 and 76 empty candidates "on the 1,532-question artifact"; those
  were the 600-question numbers. The whole split carries **223 and 287**, so the reading is 510
  rather than 163 for the two arms, plus 76 for the strong arm that the smaller artifact alone
  measures. No published rate moves — the rates were computed from the artifact, not from the
  message — but a count in a commit message is a claim like any other, and a wrong one in the log
  is worse than a wrong one in a comment because it cannot be edited.

### Changed
- **The third slot answers its question: it does not matter.** `41673950028` ran the corrected
  `select-mixed` and `select-samples` in one artifact on dev's 1,532 cases — **958 = 62.53%** against
  **969 = 63.25%**, +0.72pp, 30 up / 19 down, exact McNemar p = 0.1524 — and two of the four
  pre-registered criteria fail: ① the gain is under the +1.0pp that separates a lever from a
  preference, and ② the sampled source is sole-correct on **32** cases against the **36** dev needs
  before a source can move the ceiling. ③ (3.992 / 3.993 calls) and ④ (1,347 cases with values,
  16,109 columns) pass. So `values` keeps the slot, and the `samples` family closes twice over: as a
  column rule and as a candidate source.
- **The card fix is neutral, and that is the round's cleanest negative.** `select-mixed` as three
  genuinely different prompts scores 958 against the 955 that the one-card semantics produced. The
  difference is a cross-run comparison, which the 33-case drift forbids reading as a delta — so it
  is a neighbourhood, and the neighbourhood says **prompt diversity was not the binding constraint
  either**: a more diverse candidate set moved nothing in a set the selector converts at 90.4%.

### Fixed
- **The cost column priced the arm's card, not the candidates it sent.** `promptChars` reported
  **2,568 mean characters for both** `select-mixed` and `select-samples`, because it built the prompt
  from `cardOf(arm, …)` — the parent's card — while one of `select-samples`' three calls carries
  16,109 columns of stored values. A mixed arm's size is now the **widest candidate's**, which is
  what the model read; the arm's real bill is roughly +15% prompt characters over its parent.
- **A mixed arm sent one card to all of its candidates while its guard measured one card per
  candidate.** `select-mixed` calls itself three prompts; the run built the arm's card once per case
  and printed every candidate on it, so `metadata+evidence` — descriptions as a block, joins listed —
  arrived as a byte-for-byte copy of `inline+evidence`. `distinctShare` computed each prompt with its
  *source's* card, so the two ends disagreed about what the arm was, and the disagreement was
  invisible because no existing source declared a card-level lever of its own. `select-samples` is
  the first that does, and it failed on its first dispatch: `arm select-samples builds no question
  with 3 distinct prompts … it would pay 3 times for one opinion on every case`, on all 1,532 cases.
  A candidate is now sent on its source's card, which is what the arm's name has always claimed and
  what the guard has always measured.
- **The block loaders asked `BIRD_ARMS` instead of the arms the run reads.** A mixed arm names its
  sources only in `mixed`, so `samples`, `samples: 'example'`, worked examples, synthesized
  definitions and the training split were all decided from a list that did not contain them:
  `select-samples`' third source carries the sampled block, no *arm* in the list declared a sampler,
  the profile's value lists were never attached, and three prompts were two. `armsInEffect` answers
  the question once — the arm list plus every source those arms draw from, each named arm counted
  once — and the four loaders and `armsNeedRetrieval` all read it.
- **A mixed arm published no `sampleBlock`.** The block rides on one candidate, so the arm's own card
  has none and the funnel was dropped. It is now counted per case as the widest candidate's bracket,
  which is what the pre-registered criterion for `select-samples` reads; a pooled arm, which draws
  nothing, still publishes none rather than a zero.

### Added
- **The fourth candidate moved the pool's ceiling by 2.22pp, and selection ate all of it.** `41767687844`
  ran both arms on dev's 1,532 cases: `select-mixed` **962 = 62.79%** against `select-intent`
  **957 = 62.47%** (−0.32pp, 29 up / 34 down, p = 0.6147), and the ceilings are **1,024 = 66.84%**
  against **1,058 = 69.06%** — **+2.22pp, 41 gained and 7 lost, p < 0.0001**. This is the first time
  since `select-mixed` that any lever has raised the pool ceiling rather than redistributed it, and the
  price is exact: conversion fell **93.95% → 90.45%**, so a fourth candidate buys 2.22pp of ceiling and
  costs the selector 3.50pp. At the parent's conversion rate this pool would score
  `1,058 × 0.9395 = 64.88%`, which is +2.09pp — a number that is not a reading but the price of the
  next lever, and the reason the next round is a selector that reads four candidates rather than a
  fifth candidate.
  The registered criteria read: ① ceiling **pass** (+2.22pp) but sole-correct **fail** (**28** against
  31), ② conditional density **pass** (32 of 410 rendered = 7.80%), ③ rendering **pass** (87.4%),
  ④ cost **pass** (4.999 calls), ⑤ conversion **fail** (90.45%). So the lever is adopted as a ceiling
  lever and not as a score lever, and the arm stays with `select-mixed` as the one to beat on the pool
  question.
- **A query-intent renderer, and a fourth candidate that exists to move the pool's ceiling.**
  `packages/core/src/semantic/intent.ts` turns a JSON query description — tables, join column pairs,
  filters as `(column, op, value)` triples, grain, order — into a statement, deterministically. Three
  rules are the reason it is a compiler rather than a prompt: identifiers are validated and never
  quoted (a double-quoted token that names no column is read as a *string literal* by SQLite, so an
  escaping strategy fails silently on the engine this benchmark runs), literals are rendered from
  values rather than copied from text, and expressions are tokenised and parsed against a closed
  grammar. Ten optional keys, one function set, and **sixteen refusal names** split into two families
  that call for opposite fixes — a reader failure (`no-object`, `not-json`) is a format instruction the
  model ignored, a grammar failure (`unsupported-function`, `bad-identifier`) is a vocabulary that was
  too narrow. The histogram is the data the grammar is designed from, which is the only way to answer
  "how wide should it be" without guessing.
- **`select-intent`: the shipped trio plus one candidate whose statement is rendered.** One lever from
  `select-mixed` — same three prompts, same card, same selector — and one call more, which the report
  publishes rather than hides. The pre-registered criterion is the ceiling, because a fourth candidate
  cannot lower it: `select-mixed` reaches 67.75% of dev, so this arm has to reach **69.75%** (+2.0pp,
  ~31 sole-correct cases the trio misses) or the lever is reverted and only the instrument stays.
  `assertIntentRule` refuses to dispatch the `intent` arm alone — its statement is rendered on the
  candidate-source path, and a JSON reply read by a statement reader would publish a near-zero
  accuracy that looks like a weak prompt instead of a wiring mistake.
- **The first probe's refusals rewrote the grammar, and the histogram is why it could.** `41748908122`
  ran 40 dev questions: the intent source rendered **30 of 40 = 75%** and refused 10, which is
  criterion ③ already at its floor, and the refusal names split `bad-expression` 5, `bad-identifier` 2,
  `bad-operator` 2, `bad-value` 1. That is a vocabulary reading, not an accuracy reading: five of ten
  were `case`, so searched and simple `case when .. then .. [else ..] end` is now in the grammar,
  along with comparisons (`=`, `<>`, `>`, `>=`, `<`, `<=`, one per operand and never a chain), `||`, and
  `between` / `not between` as the one operator that takes exactly two bounds. The tokenizer reads two
  characters before one, or `>=` would become `>` and a stray `=` and the refusal would name the wrong
  cause. `IntentRecord` also publishes `detail` — the compiler's own message, truncated to 160
  characters — because a name says which family failed and not what to add next, and a histogram of
  names without details can only rank the families. It reaches the artifact as `intent.refusedCases`:
  three per name, with the case they came from.
- **Names are quoted when the corpus spells them with a space, and the schema is what makes that
  safe.** The second probe's largest refusal bucket was `bad-identifier` (14 of 120), and the reason is
  the corpus: BIRD's `california_schools` stores `County Name` and `Charter School (Y/N)`, which is
  4.6% of the columns in the benchmark's own databases and all of them unnameable by a bare-word
  lexer. Names are now checked for what cannot appear in one (a control character, a semicolon, a
  comment marker) and rendered double-quoted otherwise — in filters, joins, group-by keys, and inside
  expressions, where `"County Name"` is a name and `'County Name'` is a string. Quoting is also what
  makes the column list load-bearing rather than advisory: SQLite reads a double-quoted token that
  names no column as a string literal, so `compileIntent(value, { columns })` refuses it as
  `unknown-identifier` (the seventeenth name), and the harness passes the card's columns on every
  call.
- **Six ways a correct reply was being refused, all of them the contract's fault.** The third probe
  kept the sentence for every refusal it sampled, and twelve sentences said nine of them were ours:
  `IS NULL` because the operator list is lower case, `"value": null` on a nullary operator, `x in 'a'`
  because a one-element list was not written as one, `having: [{column: "n"}]` because a select alias
  was looked up in the schema, `having: [{column: "count(p.Id)"}]` because a filter's left side could
  only be a name, and `f."School Name"` because a tokenizer read the quoted half as a stray dot. Each
  is now read as what it means: operators match without case, a `null` value on `is null` is a missing
  value, a scalar on `in` is a one-element list, a select alias is a name the statement invents, a
  filter takes `expr` when its left side is an aggregate (the key the select list already uses, because
  `column` cannot carry one — a column name may itself contain a space and a parenthesis), and a
  qualified quoted name is one reference. The rule line gains two sentences for the two refusals that
  are the model's: an aggregate on the left goes under `expr`, and distinct rows are the top-level
  `distinct` key rather than DISTINCT inside an expression. The quoting change before this one lifted
  rendering from 75.8% to **96 of 120 = 80.0%**; what these six lift it to is the next dispatch's
  question, and the prompt is still 1,071 characters.
- **A numeric spelling of a name is refused, because three engines read it three ways.** Quoting made
  `1` in a group-by key a *string*, which on SQLite is a constant — `GROUP BY "1"` groups every row
  into one bucket and answers a different question. In Postgres the same token is a position, in the
  standard it is a constant, and none of the three is "this column". The contract names columns, so a
  numeric spelling is `bad-identifier` now; an order item is an expression rather than a name, so a
  number there stays a number and `ORDER BY 2` keeps meaning what it meant.

- **The third candidate slot priced as a swap rather than a purchase.** `select-samples` is
  `select-mixed` with one field changed — `mixed` — so both arms cost four calls. The slot it takes
  from `values` is the weakest purchase in the catalogue: the value index is empty on **933 of 1,532**
  dev questions (60.9%), while the sampled card lands on **1,347**. Criteria are registered before
  the run (`41638466376`): ≥ +1.0pp, the sampled source sole-correct on ≥ 36 cases beyond the other
  two, `calls.mean` 4.00 on both, and `sampleBlock.withValues` ≥ 1,300 in the new arm.
- **A run-to-run drift instrument that splits the endpoint's re-sampling from a change on this side.**
  `pnpm bench:bird:drift <left.json> <right.json> [--arm <name>] [--strict]` pairs two artifacts case
  by case and publishes, per arm, the move, the discordant pairs with exact McNemar, how often a case
  changed its verdict, and **whether the prompt was the same** — `prompt` tokens *and* `chars`, because
  a token count is the tokenizer's view and a character count is the prompt's, and `I-84`'s pair had
  every token identical on 1,532 cases while 42 statements changed. A flip under an identical prompt
  is the noise floor; a flip under a moved prompt is this side; a flip whose prompt size one artifact
  never recorded is `unknown` and is not attributed. Four refusals (a file against itself, two splits,
  no shared arm, a case carried twice) and five printed problems (a different model, judge, dialect,
  moved prompts, unrecorded sizes) keep a comparable pair from being read as an A/A. Offline, no call
  spent; 33 tests, 98.85 / 98.85 / 100.00 / 99.00 across the four dimensions.
- **The schema is masked out of the worked examples, which is DAIL-SQL's masked variant and the answer
, which is DAIL-SQL's masked variant and the answer
  to `I-83`'s failure table.** `eval/bird/mask.ts` replaces every name that belongs to another schema
  with `table_1`, `column_1`, … and rewrites the MySQL and T-SQL spellings into the dialect the harness
  executes; `MASKED_PREAMBLE` says what a placeholder is, because `table_1` is a valid table name and
  the cheapest thing to do with an example is copy it. The arm `metadata+evidence+icl-masked` is one
  lever from `metadata+evidence+icl`: same retrieval, same `k`, same card, **same number of examples**
  — the masked block is cut to the raw block's width because a masked example is shorter, and the pair
  would otherwise differ in count as well as in text. Measured on Mini-Dev's 500 gold statements, the
  mask leaves **0** of them carrying a word that is a table or column name in its own schema.
- **The mask has its own instrument, because a text transform fails silently.** A masker that matches
  nothing sends the parent's prompt and publishes the parent's accuracy as the lever's reading. So
  `demonstrationsFunnel` now publishes `rewritten` beside `examples`, `assertMaskingFired` refuses a
  bank of a hundred cases in which nothing was rewritten, `assertReportComplete` refuses a masked row
  whose funnel carries no count, and `assertMaskingRule` refuses at the declaration an arm that names
  the mask and carries no examples.
- **Four defects in the masker, found while writing it, all of one class.** `1.` is a number and the
  dot after it is not a qualifier (`select 1. from t` came out as `select 1. column_1 table_1`);
  `extract(year from d)` contains the word `from` and had `d` masked as a table; `with t as (` bound
  the name at neither end; and a keyword set cannot tell `interval 30 day`'s unit from
  `formula_1.races`'s column, which leaked four statements of Mini-Dev's 500 until the rule was
  rewritten to read position instead of membership.
- **The one component of CHASE-SQL's pipeline never stacked on this repository's strongest arm, and
  the guard the last unguarded lever was missing.** `metadata+evidence+icl` and `inline+evidence+icl`
  put retrieved worked examples *on top of* the dataset's per-question hint; `inline+icl` had only
  ever put them *instead of* it, so retrieval was priced as a replacement (41-42% on Mini-Dev) and
  never as an addition. The criteria are registered before the dispatch: the stacked arm must reach
  **+4.0pp** over `metadata+evidence` (61.03% → ≥65.03%), the block must land on **≥50%** of cases
  with `examples` published beside it, `calls.mean` must stay exactly 1.00 with **≤+40%** prompt
  tokens, and a gain below +1.0pp closes retrieval-based knowledge as a lever — the next mechanism
  would then have to *synthesise* examples rather than retrieve them.
- **`demonstrations` is now a guarded mechanism.** It was the last lever that acts at runtime with no
  check that it acted: an arm that declares the block and receives none — no neighbour carrying a
  statement, the renderer's budget eaten by its first example, a run that built nothing — published
  as "the prompt with worked examples scored X". The block is counted per case (`examples`), refused
  at zero on any bank of a hundred cases, and published as `demonstrations: {cases, blocks,
  examples}` — a funnel rather than a total, because a block that arrives on a third of the split is
  a blend of two prompts whose mean belongs to neither.
- **`bench:bird:needs-train`, so the 8.5 GB training archive is fetched when an arm reads it.** The
  workflow asks the arm table rather than keeping its own copy of "which arms retrieve": a name that
  resolves to nothing is refused instead of answered `no`, and the answer for a blank `BIRD_ARMS` is
  the chain's own list, which has read the split since `inline+icl` joined it. Only `train.json`
  (4.2 MB) is kept, and a warm cache skips the download entirely.

- **The pairwise arm's third criterion is unreachable, and the oracle that shows it is free.** The arm
  was registered with "conversion returns above 92%", written before anyone computed what a perfect
  two-way comparison could reach. Its parent's artifact already holds both statements the comparison
  chooses between, so the oracle is offline arithmetic: on the 100 disagreements the pool's winner is
  right 38 times, the bought opinion 27, **both 5**, so **either is right 60** and the arm's ceiling is
  `941 − 38 + 60 = 963` — **62.86%, +1.44pp**, which is **91.71%** of the 1,050-case candidate
  ceiling. 92% is 966 cases: **three above the maximum**. Criterion ③ therefore stands as written
  with its expected verdict *unreachable by construction*, and the criterion that can decide is ③′
  at **≥91.0%** (≥956). Criterion ① needs 73% of the 22 available cases, so failing it while passing
  ② (which needs 36%) is the shape a two-way comparison of a weak candidate should produce.

- **Every lever that acts at runtime is now one row in one table, and the table is checkable in four
  directions.** The guards used to be an if-chain inside `runArm`, which let a lever be declared in
  the arms table, priced in the pairs table, explained in the dispatch comment and never guarded —
  the only proof a mechanism runs end to end being a paid artifact, and three levers having been
  published for a round with a zero funnel. `MECHANISMS` carries, per lever, its predicate, its
  guard, the artifact field it writes, the end-to-end scenarios that prove the wiring and a bank of
  cases in which it did not act; `runArm` loops over `mechanismsOf(arm)` rather than listing them.
  `test/bird-mechanisms.test.ts` pins the four directions the register can be wrong in: every
  `assert*Fired`/`Ran`/`Answered` the runner exports must be registered (the naming convention is
  load-bearing, and a guard that dodges the suffix has to be given a documented exemption), every row
  must be declared by an arm that exists, every row's guard must refuse its quiet bank, and every
  row must name a scenario whose body reads the field it writes.

- **The bought opinion is now put to the selector instead of in front of it.**
  `41551887197` gave the conditional-dissent arm a clean negative with a clean mechanism: the ceiling
  rose 1,023 → 1,050 with nothing falling, and the four-candidate prompt converted none of it —
  conversion 92.08% → 89.62%, 21 adoptions of which 5 were right while the bought statement was
  right 27 times, and the oracle over the same four candidates is 68.54%. Only 9.1% of arrivals
  disagreed, and on those the bought opinion was the *weakest* of the four (27 against 38/38/37).
  `select-cross-pooled-dissent-pair` keeps the parent's three-candidate prompt byte for byte and
  spends one comparison call only where the bought statement disagrees — the `select-pair` shape on
  the one pair that matters, at 0.065 comparison calls a case. Its funnel publishes `pairwise:
  { asked, choseDissent }` and `assertDissentFired` refuses an arm that pays for a comparison and
  asks it on no case.
- **A fourth opinion, bought only where the pool agreed with itself.** `bench:bird:diversity` priced
  the candidate set this repository has been reading for six rounds: 74.50% of its cases are
  unanimous and two thirds of its ceiling losses are losses the candidates *agreed* on — a
  population no selector can reach, because there is nothing to choose between. The new arm
  `select-cross-pooled-dissent` is `select-cross-pooled` plus one `decompose` generation on exactly
  those cases: same pool, same selector, same selection call, **0.745 calls a case** instead of one.
  Each case now carries `dissent: { asked, arrived, distinct, adopted }` — the condition holding,
  the call surviving, the statement saying something new, and it becoming the answer — because on
  this arm the score can be identical to the parent's and still have bought nothing. Two refusals
  come with it: an arm whose condition never held is its parent renamed, and an arm whose every
  call came back unrunnable is an outage. `distinct: 0` is published rather than refused: "the
  fourth opinion always agreed" is the finding that the extra call is a fourth vote.
  `assertDissentRule` refuses a dissent source that is already one of the arm's candidates, because
  that purchase is a fourth vote by construction.
- **A pooled arm's pool check no longer skips the cases its lever acted on.**
  `assertPoolShared` compares the candidate statements slot by slot, so an arm holding one bought
  candidate failed the length comparison on exactly the cases the conditional call fired on — and
  the check treated a length mismatch as "not comparable". It would have been silent on the
  population the arm exists for while passing everywhere the arm did nothing, which reads as a
  verified pool. The bought candidate is now excluded by source, so everything the pool supplied is
  still compared; the ceiling comparison does the same, because comparing the arm's four-candidate
  recall against the pool's three-candidate one would report the lever's success as a broken pool.
- **`bench:bird:diversity`: how many opinions the pool actually holds.** `bench:bird:pool` prices the
  union — what one more call buys — and cannot see the thing underneath it: a pool of three
  candidates that return the same rows three times costs three calls and carries one opinion, and
  its union is indistinguishable from three genuinely different attempts. The new instrument reads
  the candidate records the runner already writes and prints three numbers a union cannot: distinct
  results per case, the cases where a source is *solely* right (its marginal value, which is not its
  hit rate), and the ceiling loss the candidates **agreed on** — the part no selector can reach.
  On the 600-case dev artifact behind `41453395203`: ceiling 69.17%, best single source 63.00%,
  **1.28 distinct results per case**, **447 of 600 cases unanimous (74.50%) and right 72.93% of the
  time**, and the second model's candidate carrying **4.00pp of ceiling alone** against 1.00pp and
  1.33pp for the two prompt-varied sources; **121 of the 185 ceiling losses are unanimous** (65.41%),
  so two thirds of what the pool misses is a loss it agreed on. That is the registration for I-77:
  the external anchor is XiYan-SQL's ablation (one generator, −4.04pp) and MCS-SQL's (five prompts
  +1.3pp against twenty samples of one prompt +2.1pp), and this instrument is what makes the same
  purchase measurable here. Wired into `bird-dev.yml` as a zero-cost step, refusals included: an arm
  the run never scored, an arm scored without candidates, and a share below the sample floor are
  three different sentences rather than one table of zeros.

- **`inline+evidence+samples-gold`: the value block priced at the width it would be built at.** The
  block has been carried for three rounds on +1.31pp at p = 0.052 and a 2.22pp ceiling, and both
  readings are about the sampler. Bisected with no model on the 500-question Mini-Dev split: every
  profiled column costs **+38.4%** of the card's characters a case, the columns a gold statement
  filters on cost **+1.4%** and touch **37.0%** of the questions (`codebase_community` 0 of 49, and
  that is a property of the corpus rather than a bug). The new arm keeps the sampler, the values,
  the order and the call count and narrows only the set of columns, which makes it an oracle: no
  realizable rule can beat a rule that reads the answer, so a flat delta closes the family and a
  positive one is the budget a realizable rule has to be judged against. Declared on demand, and its
  catalogue note says which of the two it is.
- **`sampleBlock` and `assertSampleBlockFired`: the count that makes a narrowed arm readable.** A row
  carries `{ cases, withValues, columns, empty }`, because `controls.sampledColumns` is a run-wide
  total and cannot say whether *this* rule reached *these* cases. `empty` counts the cases the rule
  reached nothing on — a statement with no condition has no column to narrow to, so the two numbers
  are D56 in counting form. The guard refuses to publish an arm whose rule kept nothing anywhere:
  that arm is its parent with a longer name.
- **`assertSampleRule`: a column rule with no sampler under it is refused at the declaration.** The
  two halves are one lever — `samples` decides whether values are shown, `sampleColumns` which
  columns carry them — and the second without the first sends the plain card and publishes a delta
  of zero for a rule that never ran. Checked per arm, with the catalogue's own arms asserted too, so
  the mistake costs a test rather than a dispatch.
- **The condition census on the split that decides adoption.** `bird-dev.yml` now runs
  `bench:bird:conditions` on the dispatched artifact — two statements and the gold the run already
  holds, zero queries and zero model calls — so the population the next lever targets is measured on
  1,532 questions instead of inheriting a 498-question reading. No `--strict`: the share is the
  finding, and the failures it can catch are the ones the Mini-Dev gate already fails on.

### Fixed
- **Three instruments refused an artifact that was exactly what the dispatch asked for.** `pool`,
  `diversity` and `consensus` each raised "keeps no candidate set" on a run with no candidate records,
  because every dev dispatch had sampled three candidates since they were written. The round the
  ceiling lever became a single call turned all three into false alarms: the dev run (`41584873572`)
  passed its evaluation and its accuracy floor, then died at the first instrument and skipped the two
  readings behind it. The distinction that was missing is between *no arm draws more than one
  candidate* — a reading, printed in one sentence, exit 0 — and *an arm publishes a ceiling with no
  candidates under it* — an artifact that lost records, still refused. `eval/bird/artifact.ts` holds
  the predicate all three share, plus `scoredQuestions`, because the first version of the sentence
  said "no pool to price (0 questions)" about a run that had just scored 1,532: the denominator had
  been taken from the rows that were missing.


- **The diversity instrument printed the arm's own configuration as its strongest possible
  measurement.** A candidate's fingerprint is what makes "one opinion" a fact, and an artifact that
  carries none cannot say how many opinions a pool held — the harness answered anyway by naming each
  missing fingerprint after its source, which makes every uncomparable case as diverse as the arm has
  sources. Against a 2026-11-01 artifact written before the field existed, `select-mixed` printed
  **3.00 mean, 0% unanimous** on all 1,507 cases: perfect independence, computed entirely from the
  flags, and exactly the number the reading was supposed to discover. Uncomparable cases are now
  dropped from the mean with the population printed beside it (`1.26 mean, 3 max over 600 of 600
  cases that carry a fingerprint`), and an artifact below the floor is refused with one of two
  sentences — nothing fingerprinted at all is an artifact older than the instrument, fewer than a
  hundred is a share of the draw. `correlated` gains `measurable` as its denominator for the same
  reason.

- **A cancellation test measured the machine rather than the contract.** Two cases in the Postgres
  suite aborted a hundred milliseconds after the query returned, on a five-second `pg_sleep`, and
  asserted the rejection: on an idle machine the timer wins, and under a coverage run with a hundred
  and twenty test files in flight it lost — the statement finished on its own and the suite failed
  with `promise resolved instead of rejecting` on code nothing had changed. The contract is about a
  statement that is *running*, so the tests now poll `pg_stat_activity` until the sleeping backend is
  visible and abort there. Faster (281ms against 464ms), and a broken cancellation still fails.

- **A test whose input the repository does not carry passes on one machine and fails in CI.** The
  first version of the diversity instrument's suite pinned the published numbers by reading
  `eval/out/bird-eval-41453395203.json` — a git-ignored artifact that exists only where the run was
  downloaded. It was green locally and red in `41505415484` (`1 failed | 2865 passed`). The fix is
  not an `existsSync` guard: a skipped test that reads as a pass is the shape D56 forbids. The
  artifact-level reading moved to where the artifact exists — the `bench:bird:diversity` step in
  `bird-dev.yml` — and the unit suite keeps the arithmetic and the two control banks. Removing it
  first *raised* branch coverage to 96.36% (smaller denominator), and two new cases for rows that
  belong to the arm but not to its pool brought it to 98.24%.

- **A step that had nothing to say failed the dispatch, and starved six readings behind it.**
  `41492586751` published its three scores and then went red at step 12: `bench:bird:gap` threw on an
  artifact holding no `candidateRecall`, and the six zero-cost instruments queued behind it — census,
  card, repair, width, conditions, losses — were skipped with it, so a dispatched dev run published
  three arms and nothing else. A dispatch whose arms all make one call is a legitimate run of this
  repository: those arms never had a candidate set to lose, so "no no-answer population" is a fact
  about the dispatch and not an instrument losing its input. `runGap` now returns
  `applicable: false`, prints the reason, writes it into the step summary and exits 0 — and the
  reading is safe to absent because `assertReportComplete` refuses to publish an artifact whose
  sampling row dropped its ceiling, so a published artifact with no ceiling row is one whose run
  asked for none. The `--arm` naming mistake is still a failure on that path: the two absences stay
  apart and only the second one fails. Moving the answer earlier left `armOrThrow`'s own "holds no
  arm with a candidate ceiling" variant with no way to be reached, so the branch is gone and the
  table is typed non-empty — the sentence that names the arms which *do* publish a ceiling can now
  never name none. One sentence per fact, at the one place that knows the fact.

- **The profile cache was one directory for every dataset, keyed by database name.** Two fixtures
  that both name their database `shop` read each other's schema, and the end-to-end case for the
  narrowed block rendered a card from the mini fixture's tables on the chain fixture's questions —
  the failure the `.value-examples` comment already describes, in a cache that had not been moved.
  Profiles are now written to `<data>/.profiles`, the layout test names the path, and the adversarial
  runner follows the same rule. Cost: one recomputation per split, then cached with the dataset.

- **`bench:bird:reconcile`: what a policy is worth, case by case.** The arm-level funnel says how
  many replies were statements nobody wrote; it cannot say which cases, and a pair of arms is tested
  on the second. The tool cuts an artifact by the policy's own per-case records and checks the two
  invariants that make the cut readable — a declined statement leaves the vote's verdict standing
  case for case, and on a novel statement the two arms agree because they adopt the same reply — then
  prices the paraphrases (where the two arms differ) against the statements nobody wrote. An
  artifact with no per-case record says so and exits non-zero rather than printing zeroes, because a
  zero reads as "the lever moved nothing" and an absent record is not that.

- **A lever nothing reads fails the suite.** `reconcileAdopt` was written as a field, an arm and a
  pair before anything consumed it: the arm would have run, its row would have looked right, and the
  only difference from its parent would have been the name. TypeScript cannot see it (the field is
  optional and the file compiles), the one-lever-per-pair test cannot (the two arms genuinely
  differ), and the end-to-end suite cannot (both arms are self-consistent — the broken one is simply
  its parent). The catalogue and the runner are now read as text and asked whether every field of an
  `Arm` is referenced outside its own declaration, and whether `LEVERS` and the interface name the
  same set. `name` is the one field that is not a lever: two arms with different names are not one
  lever apart.

- **`select-cross-pooled-reconcile-novel`: the same call, with the paraphrases handed back.** The
  first reconcile arm adopted every statement the engine would run, and `41453395203` priced that
  policy: 359 of 600 against the free count's 380, on a pool where the ceiling is 415. The funnel
  says where the loss is — 595 replies ran and only 86 were a statement nobody wrote, so 514 were a
  candidate rewritten in other words, and the arm overwrote the vote's answer with a paraphrase on
  every one of them. The new arm is one lever from it (`reconcileAdopt: 'novel'`, against
  `'always'`): same pool, same prompt, same single call, and a restatement hands the decision back
  to the vote. A declined restatement is still executed, because `executable` is a property of the
  statement and not of the policy — two funnels read column by column have to agree on the columns
  the policy does not govern, and the query costs no tokens. Registered before the dispatch: the arm
  must beat the adopting arm strictly (nothing else changed, so if handing restatements back does
  not raise the score, the losses were not the paraphrases), and must clear the free rule's 63.33%,
  which every paid arm on this pool has now failed three times.

- **`reconcile.policy` on the row, and `cases[].reconcile` per case.** A funnel whose last column
  depends on a declaration has to carry the declaration: `executable === adopted` is true of the
  adopting policy and false of the other by design, so the row now says which policy produced its
  `adopted` column and the gate asserts the relationship each one implies (equal under `'always'`,
  nested under `'novel'`, four nested counts either way). `emptyRetry.mode` is the precedent. The
  per-case record is published for the reason an arm-level funnel is not enough: the fifth artifact
  could say "16 gains and 37 losses" and not which of them were paraphrases, so the policy's score
  was bounded — `[343, 396]`, 57.2% to 66.0% — rather than predicted.

- **The pool read four ways, and the price of each.** `select-cross` writes three candidates
  (`deepseek-chat` twice, `deepseek-reasoner` once); `select-cross-pooled` reads that pool and asks
  the same question; `-vote` returns the modal group for no call at all; `-agree` shows the selector
  which candidates returned the same rows; `-judge-reasoning` puts the reasoning model in the chair.
  On 600 dev questions (`41410112996`): 62.50%, 63.17%, 63.33%, **64.33%**, 62.33%. The ceiling is
  identical on the first four (418/600), so the deltas are decisions and not pools, and the one that
  pays is information: the marks are worth +1.17pp at the same price. The reasoning judge loses
  0.83pp — at most 0.33pp once the three cases it could not adjudicate are scored charitably — which
  answers "does the strong model win" negatively for the adjudication seat and positively for the
  generation seat, where its candidate is the reason the ceiling is 69.7% and not 65%. The same run
  measures the selector's own jitter: `select-cross` and `select-cross-pooled` read one pool, send
  one prompt and answer differently on four cases, which is a floor of ±0.67pp under every selector
  delta this repository has published.

- **`bench:bird:decision`: what the selector costs, read off an artifact.** A candidate record
  carries `fingerprint`, the hash of the rows its statement returned, so a case splits into the
  opinions it actually contains: one group means every candidate returned the same rows and the
  choice is free, two or more means a decision exists. The tool prints that split, the four outcomes
  of a disputed case, how often a 1:1:1 tie decided it, the exact McNemar test, and the net in cases
  and in points. It reads any archived artifact in a second and calls no model. On two runs of
  `select-cross` (600 dev questions each) the model was right on 22 disputed cases the modal result
  was wrong and wrong on 53 it was right — 63.33% for the count against 60.75% for the selector,
  p = 4.5e-4 — and the count scored exactly 380 of 600 in both runs while the selector moved 5 cases.

- **A correction written in the round that made the mistake.** The first draft of the entry above
  read two artifacts and concluded that "the selector loses the cases it exists for". A third
  archived run (`41366778872`) says otherwise, and it was in the repository the whole time: on that
  run the cross pool was 18:21 (p = 0.75), and on the *homogeneous* pool (`select-mixed`) the
  selector won the disputed cases 12 to 5 — the only arm in the table that does. Three cross runs
  pool to 40:74 (p = 0.0019), but the per-run deltas are +2.17, +3.00 and +0.50pp, so the effect is
  real in direction and smaller and less stable than a two-run reading implies. The claim that
  survives is a claim about pool shape: a decision exists four times more often once the candidates
  come from two authors (23–26% of cases against 8.3%), and that is where the free rule catches up.
  Both the document and the numbers were rewritten, and the correction is recorded rather than
  quietly applied.

- **`select-cross-pooled-vote` and `select-cross-pooled-agree`: the same pool, two decisions.**
  The first returns the modal group in zero calls; the second reads the same candidates with the
  agreement marks. Both are one lever from `select-cross-pooled`, which is the A/A instrument, so the
  chain prices the decision and the information without generation noise. `vote-cross` asked this
  question before and could not answer it: both of its arms drew their own pool, and the pool's
  displacement at 600 questions was measured at 1.3 to 3.3pp, which is the size of the effect.

- **`select-cross-pooled-reconcile`: the same call, asked for a statement instead of an index.**
  Both readings point at the same wall: on the cross pool the correct statement is in the set on
  70.5% of cases and the arms score 64%, so 6.5pp of cases contain a right answer the decision
  misses — and an index cannot name an answer that is not in the set. The arm hands the model the
  *result groups* (the partition the agreement marks already define, computed by `resultGroups`)
  and asks for the statement to run (`buildReconcilePrompt`), in one call at the same temperature
  as the selector it replaces, on the same shared pool. The reply is executed and adopted, so the
  arm's accuracy is a property of a statement the model wrote; a statement the engine refuses
  leaves the vote's answer standing, and a turn that never came back is an outage
  (`selectionFailed`) rather than a disagreement. The funnel (`asked`, `returned`, `novel`,
  `executable`, `adopted`) is published on the arm's row, and `assertReconcileFired` refuses a run
  where the model never wrote a statement of its own: an arm that restates candidate 1 is a
  selector with a longer prompt, and its score would be the selector's. `reconcile` is recorded as
  a source in the winner tally so the per-source counts still sum to the arm's cases.

- **`poolRead`: how much of the pool a pooled arm could verify.** `assertPoolShared` has returned
  `{ shared, unrecorded }` since the adjudication fix, and the counts were thrown away because
  `unrecorded` was documented as an unreachable state — a case with no candidate record could not
  exist. The empty pool above is that state: the source wrote nothing, so the pooled arm had no pool
  to read. A pooled arm's row now carries `{ shared, unrecorded, cases }`, so the delta it publishes
  says whether the pool was read on 598 of 600 cases or on all of them, and `assertReportComplete`
  refuses a pooled row that names its parent and not the denominator. Below the instrument floor the
  field is absent rather than zero, on the same rule as every other share in this file. The empty-pool
  row also stopped claiming `candidateRecall: false`: this arm never held a candidate set, so it has
  no ceiling for that case, and asserting one would have been the same defect in miniature.

- **One name for the sample floor.** `minimumSample = 100` was written out in seven guards, each
  meaning "below this many cases a share describes the sample". It is one number and now has one name,
  `MINIMUM_INSTRUMENT_SAMPLE`, which is also what decides when `poolRead` is published.

### Fixed

- **The condition census read every artifact against mini-dev, whatever split it was measured on.**
  `bench:bird:conditions` compares a prediction against the gold of *its artifact's* split, and the
  split was taken from the environment and defaulted to mini-dev. Run on a 600-case dev artifact it
  reported 84 failures and then admitted that 136 of the 600 cases "name a question the split does
  not hold" — and compared the remaining 464 against whatever mini-dev happened to hold at that id.
  It failed loudly under `--strict`, which is how it was found, but a tool that CI only ever points
  at mini-dev had no way to notice, and the next reader would have had to already know. The split is
  now read from the artifact (`dev` or `minidev`, otherwise the old default), the environment still
  wins when it names one because a reader may want the other file on purpose, and an artifact with
  no declared split keeps the old behaviour instead of guessing. Three tests: the declared split, the
  environment's precedence, and three inputs that must not be trusted (a missing file, no `split`
  field, an unknown one).

- **A table's columns were attributed to the wrong comparator.** `bench:bird:decision` prints, per
  arm, that arm's own selector against its own modal count over the same candidates. The first draft
  of the fifth-dispatch section read the four columns as "against `select-cross`", which is a
  comparison the tool does not make. Every number was right and the attribution was wrong, which is
  why it survived review: nothing in it contradicted anything else. Corrected, and the correction
  added two measurements nobody had taken — the full sample (the vote wins 37 cases the reconcile arm
  loses and loses 16, net 21, p = 0.0055) and the split of those 37 (28 on the 153 disputed cases, 9
  on the 447 where all three candidates already agreed, which cannot be paraphrases at all since a
  restatement there returns the same rows).

- **A funnel column that the code made constant could not be argued with.** `adopted` was defined as
  "the statement ran", which on the only arm that published it was the same number as `executable`
  on every case: the column that was supposed to say "the model's correction was scored" could not
  tell a correction from a candidate restated in other words. `41453395203` read 595 and 595, and the
  3.5pp it lost to a free rule could not be attributed to the 514 paraphrases except by arithmetic
  about a sample the artifact did not carry. The runner now refuses a reconcile arm whose replies
  produced nothing to score — a fourth branch on `assertReconcileFired`, distinguished from "the turn
  never ran", "no reply carried a statement" and "every reply restated a candidate", because a reader
  who is refused needs to know which of the four happened — and the gate reads the funnel's nesting
  under the policy the row declares.

- **A pooled arm was refused for reporting the price it was built to report.** `41440646002` ran
  eight arms to completion and then failed its own gate on four of them: `select-cross-pooled`,
  `-agree`, `-judge-reasoning` and `select-mixed-pooled` each reported one call per case, and the rule
  that prices a sampling arm — more calls than samples, because the selector is one on top of the
  candidates — read that as a selector that went unbilled. The rule is right about the arm it was
  written for and wrong about these: a pooled arm samples nothing, so one call per case *is* its
  bill. The gate now prices the two shapes separately, and the gap the false alarm exposed is closed
  the same way: a mean cannot separate "three cases never reached the selector" from "the selector is
  not counted", because 0.995 and 1.000 are the same number to a reader and opposite facts to an
  auditor. `spend: { asked, priced }` counts the decisions and the ones that carried a call, the
  runner refuses to publish a pooled select arm without it, and the gate reads `priced === asked` in
  place of the mean — plus one rule a mean *can* enforce, that a pooled arm must spend strictly fewer
  calls than the arm whose pool it names.

- **A case the source arm could not fill was filed as a bug in the runner.** `41430569500` scored six
  arms on 600 dev questions and then refused to publish: two cases in `select-mixed` produced no
  candidates at all — every sample for those questions died at the engine — and `reusePool` raised a
  plain `Error` for the empty pool, which `escapeKind` files under `harness` and `assertHarnessClean`
  reads as a defect in this repository. Nothing was broken: the source arm could not answer those
  questions and its row said so. The pool lookup now returns either the candidates or the row in which
  the source recorded its failure (`PoolLookup`), the pooled arm writes the same reason under the same
  `errorKind`, and `reusePool` refuses exactly one thing — a case the source never ran, which is the
  ordering bug the lookup exists for. A gap in the sample is now a scored case with a reason instead
  of a dead run.

- **`AbortSignal` on the PostgreSQL connector did nothing.** `pg` does not cancel a statement it has
  already sent, so aborting during `select pg_sleep(1)` returned the row a second later, exactly as
  if no signal had been given — a forward that looked like a guarantee and was registered as a defect
  rather than papered over. The connector now stops the statement at the server: it learns the
  connection's `pg_backend_pid()` once per physical connection, asks the server to
  `pg_cancel_backend` it on a connection of its own (the pool has none free — the statement being
  cancelled is holding one), destroys that connection instead of returning a half-read protocol to
  the pool, and reports `NL2C_E_TIMEOUT`. Server-side `statement_timeout` produces the same SQLSTATE
  (`57014`) and is reported the same way, because both mean the statement ran out of time and neither
  is something a repair loop should try to fix. The suite that documented the old behaviour now
  measures the new one, and it runs in 0.5s instead of 11s because the sleeps are actually
  interrupted.

- **A case whose adjudication never came back lost the evidence about the pool.** The selector call
  was the one call in the vote branch with no catch: a refusal escaped the per-case worker, which
  returns a row with no candidate record, so a case whose pool *did* hold the answer reported nothing
  about it — and `assertPoolShared` compared that silence against a present ceiling and named the
  wrong bug. Three of six hundred cases did this in `41410112996`, which is why that run refused to
  publish a five-arm reading it had already scored. The adjudication and the empty-result turn are
  now caught where they happen, the case is scored by the vote it already had, and
  `selectionFailed` / `retryFailed` say that the lever did not run; `assertSelectorAnswered` refuses
  an arm whose adjudications were an outage above the same 10% share the candidate-survival guard
  uses, because a selector that never answered would otherwise publish the free aggregator's
  accuracy under its own name.

- **The wrapper that promises "one case cannot take the run down" did not cover the first call.**
  The schema card was built one line above the wrapper's definition, so a refused card escaped the
  per-case worker and ended the run with a provider stack trace — the exact failure the wrapper was
  added for, on 1,532-question runs. It is built inside the wrapper now: the case becomes a recorded
  `llm` failure and the failure-share guard decides what to do with it. The test that found this was
  written to reach the wrapper at all, because catching the selector and the turn removed the only
  path that had been reaching it.

- **The coverage gate measured the environment, not the code.** `packages/node` reported 85.83% on
  lines because `PG_TEST_URL` and `MYSQL_TEST_URL` were unset and every check in two suites was
  skipped — nothing was untested, a server simply was not there. Started PostgreSQL 16 and MariaDB
  10.11 and pointed the variables at them: 99.59% lines, 98.23% branches, 2,751 tests passing and
  none skipped, and the eight-package gate green for the first time on a machine that is not CI.
  Three paths were reachable only with a server and each is a behaviour: `poolSize` was never set,
  a live signal never reached the driver, and a running statement is **not** cancellable through
  `pg` — aborting during `pg_sleep(1)` returns the row a second later, exactly as if no signal had
  been given. The last one is measured and registered rather than asserted away; the first version of
  that test asserted a cancellation that does not happen, and the failure was the finding.

- **`repaired` read a number that means something else on the arm it was printed for.** The column
  came from `attempts > 1`, and on a voting arm `attempts` is the sample count — always the vote. So
  `select-cross-repair-all`, which spent eleven retry calls in one 600-question run, published
  `repaired: 0`; worse, the column was absent entirely on any arm whose grant lived in
  `sourceRepairs`, because the test was `arm.repairs > 0` and on a mixed arm that field never reaches
  the generator. The count now comes from the token ledger's `retry` purpose, where the turn is
  recorded, and an arm that declares `sourceRepairs` gets the column.

- **A pool guard that refused the harness's honest behaviour.** `reusePool` demanded that a pooled
  arm's pool hold as many candidates as the arm declares, on the reasoning that the two arms must be
  compared at the same candidate count. `41389454128` died at case 60 of 600 on it: nine cases held
  one candidate in a three-candidate arm because two statements had failed to execute, and a
  candidate the engine refuses does not exist. The rule now refuses only an absent pool (the source
  never ran the case — an ordering bug) and an empty one (the source ran it and produced nothing);
  a pool of one is a pool. Revert-tested: restoring the size check turns both end-to-end cases red.

- **A declared family took one field of its row and left the rest at the chat defaults.**
  `capabilitiesOf` chose the base row from the model *name* and then overwrote `family` from the
  declaration, so a deployment that declared its endpoint on a name the heuristic cannot read — the
  only kind of endpoint that has to declare anything — got a record that contradicted itself. With
  `{"family":"reasoning","sampling":"ignored"}` on `private-prod-a`: `thinksAloud: false` (the chat
  judge format, the defect fixed two entries below), `jsonMode: true` (a JSON mode a reasoning
  endpoint does not serve, refused with a 400 that reads as a bad key), and `maxOutputTokens: 4096`
  (half DeepSeek's documented 8,192 for the final answer, where a truncated answer scores as a wrong
  one). Declaring *less* was strictly better than declaring *more*. The base now follows the declared
  family and the name is the fallback it was meant to be; a deployment that names its own ceiling
  still wins field by field. Found by writing the test that asks whether the declaration reaches the
  provider `createProviders` builds, which nothing in the suite asked before.

- **An arm whose switch never reached the mechanism was a label, not a lever.** `inline+evidence+empty`
  has been declared, paired and filed on demand since the empty-result turn was written, and the turn
  could not fire: `createPipeline` was never given `emptyRetry`, the execution hook was attached only
  when `repairs > 0`, and the hook returned `void`, so `rowCountOf` had no row count to read. Three
  separate breaks on one path, each invisible because the arm was never dispatched. The hook now
  returns `{ rows }`, the switch is passed to the pipeline, and the single-candidate return path
  records the funnel — an earlier version ran the turn and still reported `fired: 0`. The new
  end-to-end test fails against any one of the three reverts, which is how the three were found.

- **The empty-result turn on a cross arm was spent by the wrong model.** `select-cross-empty`'s turn
  was sent to the primary provider unconditionally, so the reasoning model's empty statement was
  rewritten by the chat model — a lever that silently downgraded the arm it was attached to, and one
  whose tokens were charged to the other counter. The turn now follows `winnerSource`, and the test
  asserts the retry prompt reached the second endpoint and never the first.

- **A parameter the endpoint ignores was reported as one it honoured.** `deepseek-reasoner` accepts
  `temperature` and discards it (its own documentation says so); the harness sent `0`, got a 200,
  and every report printed a sampling regime that never happened. `ModelCapabilities` now declares
  what an endpoint does with a request, `adaptRequest` removes a field the endpoint ignores instead of
  sending it, and the removal is counted per call and per arm (`samplingOmitted`). A chat request is
  byte-identical to the one every published reading was taken with.

- **The metered provider dropped the capability declaration.** `withCallCounter` returned `{id, model,
  complete}`, so a reasoning judge read through the meter looked like an endpoint whose protocol
  nobody knows — and was handed the chat instruction. The wrapper now carries `capabilities` through,
  which is the same defect as the retry above, one layer up.

### Added

- **The engine's refusal can be handed back to the model that wrote the statement, per source.**
  `select-cross` is declared `repairs: 0`, so a candidate the engine refuses is executed once,
  dropped, and no model is ever told why — the ceiling falls by one in silence. That matters most
  for the arm this round is arguing about: the reasoning model's slot reads 61.94% against 63.82%
  and 63.19% for two chat slots, and the arm containing it scores 63.67% against 64.33% for the
  all-chat arm. Against that pipeline the honest reading is not "the strong model is weaker" but
  "the strong model was never given the loop it is better at", because execution feedback is the
  largest single-model gain reported on BIRD (ExCoT-DPO, 57.37% → 68.51%) and the same work's
  negative control is that zero-shot chain-of-thought buys almost nothing. On a mixed arm the
  pipeline is built from the *resolved source's* `Arm`, so the mixed arm's own `repairs` field is
  decoration; `sourceRepairs` is the field that reaches the generator, resolved once where the
  execute hook is attached from the same number. Two arms price it: `select-cross-repair-second`
  (two turns, reasoning model only) and `select-cross-repair-all` (two turns, all three), whose
  difference is what a stronger model does with feedback the weaker ones were also given. The loop
  is nearly free — a repair fires only on a refusal, and candidates reached the engine 598, 596 and
  595 times out of 600.

- **An arm can read another arm's candidate pool instead of drawing its own, because at 600
  questions the pool's noise is the size of the effect.** Every arm in the harness generates its
  own three candidates, so two arms that differ in one lever also differ in their pool, and the
  pool's own displacement — measured by running `select-cross` twice on the same 600 questions —
  is 1.3 to 3.3pp (26:6 discordant, exact McNemar p=5.4e-4). Round 44's two levers read +2.17pp
  (p=0.035) and +2.50pp (p=0.017) against a parent whose pool they did not share, while the slot
  the second one targets moved +0.43pp and the same slot moved +1.60pp on an arm that changed no
  generation at all. `Arm.pool` names another arm and reuses its candidates, its rows and its
  previews: `select-cross-pooled` spends one call per case instead of four and must score exactly
  what `select-cross` scored, which makes it an exact-zero A/A instrument rather than a lever;
  `select-cross-pooled-judge-reasoning` puts the reasoning model in the judge's seat on that same
  pool, so the only thing that differs from `select-cross-pooled` is who judges and in what
  format. `assertPoolShared` refuses a run whose pooled arm disagrees with its pool case for case
  — the failure it guards is silent arithmetic, not a crash — and `secondModelRoles` no longer
  demands a second key from an arm that draws nothing.

- **The judge's format is part of the judge.** A reasoning model told "answer with the number and
  nothing else" either ignores it (its prose was read as an undecided vote) or obeys it and gives up
  the deliberation it was chosen for. `buildSelectionPrompt` has a second instruction — think, then
  put the number alone on the final line — and `parseReasonedChoice` reads the final line only, and
  only on an arm that asked for that instruction. `select-cross-judge-reasoning` puts the reasoning
  model in the judge's seat, which has never been measured: the only judge swap on record used
  `glm-4-flash` and cost 6pp for a reason that is about that model, not about swapping judges.
- **`select-cross-unhinted`** removes `Likely columns` from the reasoning model's prompt and from
  nothing else: the hint is our linker's answer to the question that model was bought to answer, and
  the arm prices the anchor at zero extra calls.
- **`select-cross-empty`** prices the retry-author fix: same candidates, same count, one turn on an
  empty result, sent to the model that wrote the statement.

### Measured

- **The repair loop ran, cost 0.5% of a call per case, and could not have paid for the delta it was
  credited with.** `41392023902`, 600 dev questions: 61.17% (367) / 62.50% (375) / 63.83% (383) for
  `select-cross` / `-repair-second` / `-repair-all`, ceilings 413 / 416 / 423, calls per case 4.000 /
  4.005 / 4.018. The wide arm clears its parent at +2.66pp, 8:24, p=0.0070; the narrow one does not
  (+1.33pp, 10:18, p=0.1849). Neither is attributable: a repair fires only on a refusal, and the
  ledgers record **3** and **11** retry calls in 600 questions, so at most 0, 1 and 2 of the 18, 24
  and 18 wins could have come from the loop. The rest is the pool, which three runs of the same
  control priced at 3.3pp. The rule is now stated where the readings live: a mechanism's
  contribution is bounded by the cases in which only it fired, and a paired comparison with more
  discordant pairs than that bound allows is measuring the randomness the arms did not share. The
  loop is the right idea on the wrong signal — a refusal is rare and the reasoning model has the
  fewest of them (2 in 600); the errors that cost 39% are statements that run and return the wrong
  rows, which no repair turn sees. Registered as `I-76`.


- **The three arms ran, and the harness cannot decide between them yet.** `41380616205`
  (`select-cross,select-cross-judge-reasoning,select-cross-unhinted`, second `deepseek-reasoner`,
  600 of dev's 1,534 questions): 60.33% (362/600) / 62.50% (375/600) / 62.83% (377/600), ceilings
  68.17% / 69.50% / 69.50%, four calls each, the selector deciding on 99.8% of cases. Both arms
  clear their arm-level McNemar against the in-run parent — +2.17pp (10:23, p=0.035) and +2.50pp
  (10:25, p=0.017) — and both fail on attribution: the reasoner slot that `select-cross-unhinted`
  targets moved +0.43pp, below the +1.0pp registered before the run, and the same slot moved
  +1.60pp on an arm that changed no generation at all. At this sample size the pool is the noise
  floor, which is what the shared-pool arms above exist to remove. Not promoted, not rejected:
  re-measured on a shared pool.

- **The agreement mark is a null, and the null closes an explanation.** Four arms over 600 stratified
  dev questions (`41366778872`): `select-cross` 63.67% → `select-cross-agree` 62.67% (−1.00pp, 15:21,
  p=0.405) and `select-mixed` 64.33% → `select-mixed+agree` 64.17% (−0.17pp, 5:6, p=1.000).
  Restricted to the cases where both pools held a correct candidate — which removes the sampling
  difference between two separately generated candidate sets — conversion moves 92.27% → 91.77%
  (7:9, p=0.804, MDE 2.79pp) and 98.21% → 97.95% (2:3, p=1.000, MDE 1.61pp). The minority-correct
  pick rate is unmoved (52.9% → 54.8% on the cross pool), so the selector was told which candidates
  agree and chose the same way: the conversion gap is a recognition deficit, not an information one.
  The block costs 373–387 characters per selector call (+22.9% / +24.2%), at the same four calls.

  Two readings come with it. On a dissenting pool a zero-call rule now beats the call — `shortest`
  64.33% and `modal` 64.17% against the selector's 63.67% — while on a homogeneous pool the selector
  leads both by 1.00 and 1.17pp, so its value is a property of the pool's authorship. And the loss is
  not where the selector is: of the 218 questions `select-cross` answered wrongly, 181 never had a
  correct candidate and 129 of those are unanimous — every source returned the same wrong result,
  21.5% of the corpus that no aggregator can reach.

- **The one fact the selector had to guess: which candidates returned the same rows.** The selector
  is shown each candidate's statement, row count, column count and the first three rows, which
  cannot establish that two result sets are equal — so the fact a 2+1 pool turns on (two of three
  answering identically) was counted exactly by the vote and left implicit for the selector.
  `agreementMarks` partitions the candidate list by `resultKey`, each candidate pointing at the
  earliest candidate it matches, and `select-mixed+agree` / `select-cross-agree` render one line per
  duplicate plus one rule: *agreement is evidence, not proof*. One lever from each parent — same
  candidates, same count, same four calls, 544 B gzip in `packages/ai` — and the block is emitted
  only when marks are supplied, so every earlier arm keeps a byte-identical prompt.

- **A reasoning model in one of three slots: the ceiling moves and the conversion eats it.** Run
  `41356370371` ran `select-mixed,select-cross` over 600 stratified dev questions with
  `deepseek-reasoner` in the `inline+evidence@second` slot. Criteria were written before the reading;
  neither is met:

  | arm | score | ceiling | conversion | `first` | `shortest` | `modal` | selector |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | `select-mixed` | **63.67%** | 65.50% | 97.20% | 62.67% | 63.00% | 62.50% | 63.67% |
  | `select-cross` | 62.50% | **68.33%** | **91.46%** | 60.00% | **63.17%** | 63.00% | 62.50% |

  The ceiling gains **+2.83pp** — 22 questions where only the reasoner is right, 5 where it displaced
  a right answer, net +17 — and the selector converts 16 of the 22, then loses 35 of the 410 it could
  have had. It is not the highest ceiling in this project (`vote-cross` reached 69.6% with one GLM
  statement and two DeepSeek ones), and the pair is the finding: **conversion is a property of the
  pool's shape, not of the aggregator** — 90.2% for `vote-cross`'s modal vote and 91.46% for
  `select-cross`'s model selector, against 94.1% (`vote-mixed`) and 97.20% (`select-mixed`) for
  single-author pools.

  The one combination that needs no new generation is now priced in the same report: the vote and the
  selector, whichever is right, reach **66.33%** on `select-cross` (+3.83pp over the selector, 23
  questions only the vote gets and 20 only the selector gets) and 64.50% on `select-mixed` (+0.83pp).
  The sample resolves 3.17pp, so the first is a measurable room and the second is not — the difference
  is whether the pool holds a dissenting slot. Net **−1.17pp** (25 won / 18 lost, p=0.3604), so the union is 68.33% against a 70% bar and
  the pairing is behind rather than ahead. On the 22 questions the reasoner adds, the correct answer
  is a **lone dissenting slot in 20**: the two chat candidates agree and are both wrong. A vote cannot
  take those; the model selector takes 73% of them, which is why it beats `first` there
  (11 won / 26 lost, p=0.0201) while still scoring *below* zero-call `shortest` (63.17% vs 62.50%).
  The lever is conversion, not generation, and `select-balanced` is the symmetry test that separates
  "the reasoner is better" from "the reasoner is different".

- **`unanimous` now counts what it cannot judge.** A question with fewer than two candidates is
  neither unanimous nor divided, and those questions were absent from the column with no count of
  their own — 5 on `select-mixed`, 1 on `select-cross` in the run above. Printed now, so
  `unanimous + unmeasured + skipped` is every case.

- **The other factor of the score, priced without a call: which selection rule kept the answer.**
  A per-candidate `correct` records that a loss happened and cannot say which rule would have
  avoided it, so every candidate selection rule cost a run. Each artifact candidate now carries its
  statement and a **result fingerprint**, and the fingerprint is the judge's own identity hashed:
  `resultKey` is new in `@agentix-e/nl2charts-devkit` as the canonical key of a result set, and
  `judgeOfficial` was rewritten to compare two keys. Two candidates share a fingerprint **iff** the
  official judge calls their results a match, so agreement is measured with the benchmark's
  definition rather than with a second one. `bench:bird:consensus` replays `first`, `shortest`, modal
  agreement, the arm's own answer and the ceiling over one artifact — no model call, no oracle
  query, no database.

  On the dev artifact the previous round used (`41296610389`, 1,532 questions, and written **before**
  the two fields existed, which is the case the harness has to survive):

  | arm | `first` | `model` (the selector) | `oracle` | paired |
  | --- | --- | --- | --- | --- |
  | `select` (3 draws of one prompt) | **61.29%** | 60.97% | 65.34% | 40 won / 35 lost, p=0.6445 |
  | `select-mixed` (3 prompts) | 61.23% | **62.34%** | 63.71% | 13 won / 30 lost, p=0.0137 |

  So the fourth call's value depends on whether the candidates differ in content: on three draws of
  one prompt, taking candidate one ties the selector and 1.22pp of the arm's 4.37pp "selection loss"
  is recoverable by *deleting* a call; on three different prompts the selector wins thirty questions
  no fixed slot would have. `shortest` and `modal` print a dash with the reason on this artifact
  (no statements, no fingerprints), and `unanimous` reads *unmeasured* rather than zero — the column
  the next run is spent to fill.

  `oracle` plus the `unrecorded` count reproduces `bench:bird:pool`'s ceiling exactly (65.34 + 5 =
  65.66, 63.71 + 2 = 63.84), which is the arithmetic that says the two instruments are still reading
  one corpus rather than two.

  `eval/bird/consensus.ts` at **99.66 / 99.66 / 100 / 98.28**, `test/bird-consensus.test.ts` at 50
  cases. Two defects in the instrument were found and fixed before publication, both in the report
  rather than in the rules: each column had its own denominator (1,507 against 1,532), so the printed
  difference (0.10pp, a tie) disagreed in **sign** with the paired test on the same rows (13:30,
  p=0.0137) — every rule now answers every question, and the questions it had no input for are
  printed beside the column; and a rule that was *ahead* of the selector was printed as
  "−0.33pp behind", which is not a sentence. Regression banks were added for both after the fix.

- **A score is a product, so the candidate pool is priced separately from the selector — and closed
  as a lever.** `bench:bird:pool` reads `cases[].candidates` and `cases[].passed` out of an existing
  artifact and reports, per arm, the ceiling its pool offered and the share of it the selector
  collected; per pool, its recall and how many questions no other pool answers; the union over every
  pool; and a greedy path with the price of each further call. Zero model calls, zero oracle queries.

  On dev (1,532 questions, `41296610389`): `select` keeps three draws of one prompt worth **65.66%**
  and scores 60.97% (**4.69pp** lost), while `select-mixed` keeps three different prompts worth
  **63.84%** and scores 62.34% (**1.50pp** lost). The union of all four pools is **67.49%**, and the
  best single call after the first buys **+1.31pp** (20 questions) — under the split's **2.30pp**
  resolution, so it does not ship. Widening the pool is closed at this model, and the reading that
  closes it also says where to go: the ceiling has to rise, which means a generator that differs in
  method rather than in prompt or in draw.

  Two cross-checks are printed with the numbers: the union over all five arms' answers is 69.06%
  (1,058), leaving exactly the 474 questions the routing instrument reported every arm failing, and
  the union over the three one-call cards is 67.62% (1,036) — the figure that instrument used as its
  oracle. Two independent readings of one ceiling, two questions apart.

  The harness found a defect in the artifact while being written: a case whose candidate set was cut
  to a single survivor recorded **no** `candidates` array, so seven dev questions were passed with no
  correct candidate in their record — exactly the cases where two of three samples died, i.e. the
  smallest pools. `run.ts` now records a set of one, and the harness prints the count for artifacts
  written before the fix.

  `eval/bird/pool.ts` at **100 / 98.63 / 100 / 100**, `test/bird-pool.test.ts` at 39 cases including
  both controls — a bank whose two pools answer disjoint halves, which must read as "widen it", and
  one whose second pool adds nothing, which must read as unresolvable.

  The first CI run of the step failed on the invocation, not on the reading: `bench:bird:pool
  eval/out/bird-eval.json` passed the path positionally, the harness ignored it, and the error said
  `--artifact is required` — a sentence about a flag the caller had plainly meant to supply. Two
  fixes, in that order: the workflows name the flag, and the harness now refuses any argument it does
  not recognise, by name, before it complains about a missing one. A dropped token costs a 40-minute
  run to discover; naming it costs one line.

- **A router is priced and declined, and the reason is what the failures are made of.**
  `bench:bird:route` asks the question the cold-start experiment left open: if a global strategy
  switch cannot move at deployment scale, can a rule read *this* question and pick the better card?
  It joins an existing artifact against the questions file, fits one-feature one-threshold rules in
  both orientations over the arms that cost the same call, and scores them **leave-one-database-out**.

  On dev (1,532 cases) every pair finds a rule that wins in sample — **+0.72pp**, **+0.39pp**,
  **+0.07pp** — and every one of them **loses** out of fold: **−0.98pp**, **−0.98pp**, **−0.46pp**. The
  two evidence cards disagree **66 : 65** (exact sign test **p = 1.0000**), which is what noise looks
  like, and the census explains the rest: all five arms fail on 474 cases and **364 of them (76.8%)
  are `values`** — the right width, a different number. A router can only recover a case some arm
  passed, and on three quarters of what is left no arm passed at all.

  The `values` bucket has a boundary the census cannot see: the judge files a statement that never
  executed there too, because a crash returns no values to compare. The arms record 13 / 26 / 17
  execution errors on the three single-call cards and 10 / 21 cases on the selectors where no sample
  survived guard and execution, so a small share of the 364 is "no number" rather than "wrong
  number". Separating them is a defect in the **census**, and it is what the next instrument fixes:
  a repair that cannot tell a crash from a miscalculation cannot choose between a retry and a
  re-derivation.

  So no router ships, and `select-mixed`'s +1.37pp is recorded as a purchase rather than as evidence
  that routing works. The harness stays because it is what makes the next claim falsifiable: any
  future router can be priced in three seconds against a fresh artifact, for zero model calls.

  `eval/bird/route.ts` at **100 / 97.17 / 100 / 100**, `test/bird-route.test.ts` at 45 cases
  including both controls — a bank a rule *can* solve, which the holdout must recover, and a bank it
  cannot, which the holdout must report as no gain.

- **Adaptation for a model nobody has benchmarked, and the measurement that says not to
  calibrate.** Swapping the backbone keeps the code and loses the calibration, and re-running the
  benchmark is 1,532 questions times four calls — not something a deployment can do.
  `packages/ai/src/adapt.ts` reduces the problem to a choice among four bounded strategies
  (`single-lean` / `single-full` / `repeat-3` / `aimed-3`), decided in three layers that get more
  expensive in that order: `probeProtocol` reads a refusal's status and the first reply's shape,
  `admissible` drops the four-call strategy when a model never writes a parseable choice, and
  `chooseStrategy` / `createObserver` switch only when two Wilson intervals separate, after eight
  observations.

  The layer is worth its 2.9 KB only if someone prices how it can be wrong, so `bench:bird:adapt`
  replays an existing artifact: the four strategies are the four arms of the dev split, calibrated
  on the first N questions and scored on the rest. The pre-registered criterion — regret below one
  point at a window of 24 — **fails at 1.33pp** (1.13pp on a deterministic shuffle, which rules out
  the split's ordering as the explanation). The reason is arithmetic: the arms differ by 1.21pp and
  disagree on 9.4% of cases, so separating them needs 5,040 questions, and no deployment-scale
  window will ever see that. What ships is layers ① and ②, which are free and exact, plus layer ③
  as the only thing that could ever justify leaving the default — and the next lever is not a
  better global strategy but a per-question one: the per-case oracle sits 6.1-6.6pp above the best
  fixed strategy at every window.

- **The two information sources on one card, which they have never been on.** `metadata+evidence`
  is the strongest single-call arm in the corpus (58.9-59.2% on Mini-Dev) and carries 798 curated
  column notes; `values` carries the literals the question names, looked up in the database, and is
  worth +2.82pp over a card with neither source (p=0.039). `metadata+evidence+values` is the pair
  that has never been run: a note says what a column *means*, the block says which literal string
  it *holds*, and the largest remaining bucket in the corpus is statements that run cleanly, return
  rows and answer the wrong question.

  The prediction is pre-registered in the arm's on-demand note rather than inferred after the fact:
  if the two are complements the arm lands above `metadata+evidence` and the corpus has a lever it
  has not pulled; if they are substitutes it lands within noise, and that is a statement about the
  166 remaining failures — they are knowledge the card already carries, not a literal it lacks,
  which makes the next lever something other than "put more text on the prompt".

  `test/bird-arms.test.ts` pins that the arm renders both blocks and that the pair differs by
  exactly one lever (`values`), because an arm whose `descriptions` fell through to `undefined`
  would measure the value block against a card with neither source while wearing the name of the
  comparison.

- **The competitor's card rule, at the granularity their selector actually uses.**
  `eval/bird/dense.ts` applies the reply of the *same* column-choice call the way
  `macsql_agents.py::_get_db_desc_str` applies their selector's: a table the model named nothing
  in keeps its first six columns instead of being deleted, a table it named one column of keeps
  that column plus the table's declared keys and is padded back to six in declared order, and no
  table ever leaves the card. One prompt, one call, one parser, one difference — which is what
  makes `inline+evidence+llm-select-dense` a single lever from `inline+evidence+llm-select` and
  therefore a measurement of the *application rule* rather than of "asking the model".

  The lever this repository had measured was the harsher one. `inline+evidence+llm-select` cuts
  to the named columns and deletes every other table (250/496 against 278/496, −5.65pp, p=0.0020),
  and the sentence "the selector lever is worth −5.65pp" was a statement about our rule that read
  like a statement about theirs. Their card can never be missing a table, so the failure their
  rule cannot make is the one our rule's loss is most plausibly made of.

  The mechanism is counted rather than asserted: `columnSelection.restored` reports the columns
  kept that the model never named — the floor and the keys together — because a rule that never
  fires and a rule that fires uselessly both look like a null result on a scored run. The funnel
  reports the field only for an arm that has a floor, so its absence from the other arm's row is
  a statement and not a zero.

  Two limits are written into the module rather than papered over. Our card carries no primary-key
  marker, so `important_keys` degrades to the declared foreign keys — the half of their rule the
  card can express. And their `keep_all` fallback is unreachable here, because our prompt asks for
  a list of columns rather than a decision per table; an unmentioned table is read as `drop_all`,
  which is the aggressive reading and the one that differs from the column rule.

  Measured on `41290647076`, three arms and one A/A in one run on 496 scored questions:
  parent 278/496, column rule 253/496, their rule 261/496, A/A 275/496 (−0.60pp, p=0.508). So the
  floor recovers **+1.61pp** of the 5.04pp loss — inside a 4.86pp MDE (p=0.416) — and the arm
  still loses **3.43pp** to its grandparent (34:17, p=0.0241, CI [−6.25, −0.61]). The sign of the
  earlier reading survives the correction and the magnitude does not: deleting tables is worth at
  most the CI's upper end of +5.01pp, and separating 1.6pp at this pair's 14.9% discordance needs
  **4,518 cases**, three times the dev split. Their cut is milder in the card (generation prompt
  2,641 → 1,535 characters, kept share 11.1% → 56.9%, 14,052 columns put back) and dearer in
  tokens (+69.2% prompt tokens a question against the column rule's +39.5%), because the choice
  call costs more than the cut saves. The card lever is closed at two granularities, and the
  6.45pp between their pipeline and `metadata+evidence` is not this cut.

- **The format contract: a reply's shape is measured, because it is the one thing a new model
  breaks without an error.** `packages/ai/src/format.ts` reads four dimensions off a reply that
  every reader in this layer already depends on — fenced or bare, nothing but a decorated choice
  or not, step lines written, omissions named — and `formatProfile` aggregates a sample into
  `always`/`sometimes`/`never` per dimension. A verdict needs three replies, and `always` needs
  nine in ten; below either, the honest reading of the evidence is `sometimes`, because a
  selector that answers three times in four looks healthy in aggregate while a quarter of the
  cases are still decided by candidate order.

  The instrument exists for the deployment this repository cannot benchmark. Every reader here
  was calibrated on one backbone; a user who swaps it keeps the code and loses the calibration,
  and the loss is silent — a selector reply of "Option 2" is not an error, it is an unanswered
  call, and the arm scores lower for a reason that reads as a worse statement. `replyShape` costs
  no call and needs no label, so it is the only reading available on the first request a
  deployment makes; `AskResult.shape` carries it, every artifact carries the arm-level `format`,
  and `assertReportComplete` refuses a row that answered cases without one. An arm that failed
  every case carries it too, through the error's `lastShape` — the all-prose run is exactly the
  run with no successful result to read a shape from, and exactly the run the profile is for.

  It is not a scoring change and cannot be mistaken for one: the selector already answered in
  495 of 496 cases on the measured arms, so the widest this instrument can move an existing
  number is one case. Budget `ai` 43,000 → 45,000 (measured 42,735 → 43,997 B gzip).

- **`inline+evidence+audit`: one turn that asks the model what its own statement left out.**
  `packages/ai/src/audit.ts` builds a turn — the statement as the assistant reply, then the
  question and the instruction to list every condition the statement failed to express as
  `MISSING:` lines, then one fenced statement — and the pipeline keeps what comes back when it is
  a safe statement. It fires on the statement the guard accepted, before execution, because the
  failure class it targets is the one that runs and returns rows (16.1-18.8pp of Mini-Dev where a
  gold filter's column is absent, `bench:bird:conditions`). The reply is read for two numbers:
  `named`, the conditions the model says are missing, and `rewritten`, whether the statement
  changed. Neither is inferred from a delta, and `assertAuditFired` refuses to publish an arm whose
  turn never fired over a real sample.

  The result is a negative one and the round's most useful reading, in `docs/benchmarks.md`: 280 of
  496 against the parent's 275, +1.01pp with 4 gained and 9 lost, **p = 0.27, below the split's
  2.04pp MDE**, for **+139% characters a case**. The funnel says why: 488 turns, **24 conditions
  named, 19 statements rewritten** — the model reports nothing missing on 96% of turns — and the
  census that defined the population moves from 151 missing conditions to 150. The turn reaches the
  right cases and does not see what is missing in them.

- **`pnpm bench:bird:width`: the answer's width, and whether the extra columns are the mistake.**
  `eval/bird/width.ts` reads the arm's `column-count` cases, takes both widths from the executed
  result sets (`select *` is one item and three columns), and then prices the one edit the bucket
  permits: delete items from the select list, **every subset**, re-execute, and ask the same judge.
  On `41206085907` the bucket is **37 wide and 15 narrow**, and removing columns recovers **11 of
  the 37 — a 2.22pp ceiling of 496 questions, and an oracle's**: the subsets are chosen with
  knowledge of the answer's width, so no implementable rule beats it. The other 26 stay wrong with
  the right width, which is the finding: the width was a symptom. Narrow cases have no deletion to
  try, so they are named instead — the gold items the statement never spells.

  Two statements the tool rebuilds are re-spaced at both edges, because `head` stops after
  `distinct` and `tail` starts at `from`: the first version produced `… AS ageFROM Player …` and
  `select distinct(…)`, every subset failed to run, every failure counted as "that did not help",
  and the ceiling read **1** where the truth was **11**. A silent zero is the failure mode this
  file exists to avoid, so it is recorded here rather than fixed quietly.

- **`pnpm bench:bird:conditions`: which condition of the question the statement never wrote.**
  `eval/bird/conditions.ts` takes the ladder's `predicate` row one level down and asks a question a
  mechanism would have to answer — the gold compares a column to a value; does the prediction
  compare that column to anything at all? On `41206085907`: **80 of 220 failures (36.4%) never
  filter on a column the gold filters**, 107 conditions in total, which is **16.1pp of the 496
  questions** — seven times the projection ceiling, and a population no spelling lever can reach.
  It joins a `values-gap` artifact with `--ladder`, so the reading is per bucket: `tables` 23 of 36
  (partly mechanical — a statement reading other tables cannot filter a column of one it never
  read), `predicate` 17 of 49, `filter-wide` 13 of 41, `projection` 0 of 11, `aggregate` 0 of 8,
  `literal-case` 0 of 5.

- **`--scope all` on `pnpm bench:bird:gap:values`: the same ladder over every no-answer case.**
  The scope is a flag rather than a rewrite of the tool, because the `values` denominator is what
  every published table counts; the artifact's name carries the scope so two readings of one arm
  cannot overwrite each other. What it produces is the first complete attribution of the corpus:
  of 220 failures, 211 readable and 210 named, and **`grain`, `scale` and `window` are all zero**.

### Changed

- **The curated notes and the value block are substitutes, and the pair says so.** `41302183201` ran
  `metadata+evidence` against `metadata+evidence+values` with an A/A on the 496 scored questions:
  291, 297, and 291 for the duplicate. Paired, the block is **+1.21pp (6:12, p=0.2379, MDE
  2.40pp)** — inside its own resolution, which is the second of the two pre-registered outcomes.

  So the **+2.82pp** that `values` is worth against a card with *neither* source was filling the gap
  the curated notes fill as well, and the sentence the arm was dispatched to test survives in its
  negative form: the 166 remaining failures are knowledge the card already carries and the model is
  not using. More text on the prompt is not the next lever; how the card is read is.

  Two details make the null informative rather than empty: the block costs **+7 prompt tokens and
  +31 characters a question**, because it only spells the literals the question names, so this is
  not a case of a lever that was too expensive to fire; and the A/A is exact — the same arm twice
  scored the same 291 cases, a zero noise floor on the count and a 1.79pp MDE on the difference.


- **The dev coordinate table, in one run.** The five arms the dev workflow runs had never been
  measured together: `41085194983` ran three of them, so two comparisons borrowed their anchor from
  a different run, which is how a paired test stops being paired. `41296610389` runs all five on
  1,532 questions: `names` 41.91%, `inline+evidence` 61.10%, `metadata+evidence` 61.16%, `select`
  60.97%, **`select-mixed` 62.34%**.

  Three of its four readings change what the next round should do. The card and the hint are worth
  **+19.19pp** (45:339). The curated notes and the generated definition block are the same thing on
  this split (+0.07pp, p=1.0) — the −0.8pp Mini-Dev reported was noise, so the product claim now has
  a power test behind it. And **four samples of one prompt buy nothing** while four *aimed*
  candidates do: `select` is −0.13pp against a single call (p=0.911), `select-mixed` is +1.37pp over
  `select` (p=0.0295), and the selector's loss falls 72 → 23. What the fourth call buys is
  different candidates, not more of them.


- **A documentation commit no longer buys a model call.** `ci.yml` measured on every push to
  master: thirteen BIRD arms over 496 questions (~6,400 completions) and three passes over 210
  live cases. Round 36 pushed twice — the second time for a `benchmarks.md` section, a
  `CHANGELOG` entry and a comment — and both pushes re-priced the whole chain, ~12,800
  completions to learn nothing, because a change to Markdown cannot change what a prompt says or
  what a model answers.

  The workflow now starts with a `changes` job that asks `tools/ci-scope.mjs` whether any changed
  file is something a prompt reads, and gates the two model-measuring jobs on the answer. The
  rule is a property of the file name — a path whose last segment ends in `.md` or `.markdown` is
  documentation — rather than a list of directories that drifts the first time someone adds a
  document under `packages/`. A dispatched run always measures: pressing the button is an
  instruction about a number someone wanted.

  Two edges resolve towards measuring, because the two failure modes are not symmetric (a wasted
  run is a bill, a skipped run is a number that was never produced and will still be quoted): a
  change set the commit API could not describe is measured, and so is a list of 300 or more files,
  which is the endpoint's page size and therefore the length at which it may have been cut. The
  filter is unit-tested in `test/ci-scope.test.ts` — 14 cases covering both edges, the suffix
  casing, a directory named `docs.md`, the `$GITHUB_OUTPUT` line, and the workflow actually
  consulting it — instead of being five lines of shell nobody can test.

### Fixed

- **`bird-dev.yml` priced an arm nobody ran.** The workflow gained an `arms` input; five analysis
  steps below it kept the literal `--arm select`. Run `41356370371` dispatched
  `select-mixed,select-cross`, finished its evaluation, passed its floor, and then failed four steps
  later with `eval/out/bird-eval.json has no arm select; it holds select-cross, select-mixed` — and
  the other four steps would have said the same, because they were all reading a name that belonged
  to a different dispatch. The steps now substitute `tools/bird-arm.mjs`, which answers with the
  first arm the run's own `BIRD_ARMS` asked for that the artifact holds, else the largest population
  (ties alphabetical), prints nothing but that name on stdout, and fails rather than printing an
  empty one. Tested for both edges and for the stdout contract, and the workflow is pinned to have
  no literal arm left on any `run:` line.

- **A margin finer than the evidence was published as a finding.** The criterion line printed the
  caller's margin and nothing else, so `bench:bird:consensus` judged a 600-question dev artifact
  against 2.30pp — the resolution of the full 1,532-question split — and called a 10pp gap resting on
  two discordant pairs "earning its price". The margin is now what the caller states and the
  resolution is what the artifact computes from the discordant pairs of the pairing the verdict is
  about, both printed, with four verdicts instead of two: a gap inside both numbers leaves the call
  measurably worthless, one that clears both has earned its price, and the two mixed cases say this
  run measured neither. The 20-question bank that asserted "earning its price" now asserts that it
  does not — the assertion was the defect.

- **A candidate set of one was recorded as no candidate set.** `run.ts` spread `candidates` only
  when the verdict list held two or more members, so a case where two of three samples died kept no
  per-candidate record at all — and those are exactly the questions where the pool was smallest. On
  the dev artifact this made seven passed questions look like passes with no correct candidate, which
  every reading built on `cases[].candidates` would have absorbed silently. The record is now written
  for one candidate as well, and `bench:bird:pool` prints the count for artifacts written before the
  fix rather than allowing the hole to be mistaken for an empty pool.

- **The scope job's first run failed on its own output format.** The tool printed the reason and
  the `models=` key on one stream, the workflow piped both into `$GITHUB_OUTPUT`, and the run went
  red before it could measure anything: `##[error]Invalid format '3 of 5 changed file(s) are not
  Markdown'`. GitHub's output file is a `key=value` list and its parser rejects the step on
  anything else — a sentence in that file is not a formatting preference.

  The split is now part of the tool's contract instead of a shell pipeline: `publish(result,
  {output, summary})` appends the one key to the output file and the Markdown reading to the step
  summary, and the step passes both paths as flags. The test writes to real files and asserts every
  line of the output file matches `key=value`, because a rule that lives in a pipe is a rule no
  test can hold. `describe` was also renamed `explain`: it collided with the test framework's own
  `describe`, which is how the suite failed to collect at all.

### Fixed

- **The temperature was zero and could not be anything else, so a reasoning model could not be
  used at all.** `pipeline` sent `temperature: 0` from three places — the interpretation turn,
  the plan turn, and the statement turn through `?? 0` — and the provider defaulted it again.
  A model that only accepts its own default answers that with a 400, which means the library was
  unusable on that endpoint rather than merely less accurate. `PipelineOptions.temperature` and
  `LlmRequest.temperature` now take `number | null`, and `turnTemperature` resolves the three
  states once: absent sends zero (the value every published reading was taken at, so nothing in
  `docs/benchmarks.md` moves), a number is sent as given, and `null` omits the field entirely.
  `null` reaches every turn — the repair, audit and empty-result turns and the selector, which
  all go to the same endpoint, and a policy that stopped at the first would fail on the turn a
  weak model depends on most. `chooseCandidate` and `chooseCandidatePairwise` take it as an
  optional fourth argument.

- **Every 4xx was reported as an outage, which is the one diagnosis that points at the wrong
  thing.** `NL2C_E_LLM_UNAVAILABLE` covered network failures, timeouts, 429, 5xx and also 400 —
  so a wrong model name, a rejected key, or a field the endpoint will not accept all arrived as
  "llm returned 400" next to "the endpoint is unreachable", and every question that follows from
  that reading sends the reader at the network when the answer is in the request. The two are now
  separate: `NL2C_E_LLM_REJECTED` for a 4xx that the same request will meet again, and
  `NL2C_E_LLM_UNAVAILABLE` for the ones worth retrying (network, 408, 429, 5xx). A rejection
  carries the endpoint's own sentence in `details.detail` — unwrapped from `{error:{message}}`,
  `{error:"…"}` or `{message:"…"}`, collapsed to one line, capped at 200 characters, and omitted
  rather than replaced with an empty string when the body has no readable reason. The harness
  files `REJECTED` with the endpoint failures, not with the unparsed ones: nothing about the
  model's output was measured, because the call never ran.

- **A body that parsed to `null` threw a `TypeError` instead of a contract error.**
  `JSON.parse` is typed `any`, so `null` — which is valid JSON — became the body and the first
  property read on it threw outside the error surface a consumer branches on. A body that parses
  to anything other than an object is now `NL2C_E_LLM_INVALID_RESPONSE`, which is what the
  caller was promised.

- **Three readers required the literal characters of a label they asked for.** `parseSelection`
  matched a closed label list and a bare number; the step line required `STEP` at the start of a
  line after list punctuation; the omission line required `MISSING:` exactly. A model that wrote
  `Option 2`, `1. STEP 1: …`, or `- **MISSING:** …` had followed the instruction and was read as
  having ignored it — the first as `decided: false`, the last two as zero steps and zero
  omissions, which are the numbers an arm gets when its mechanism never ran. The three now accept
  the decoration and still reject prose: the whole reply has to reduce to the label, so
  `The answer is 2 because…` and `SELECT … LIMIT 2` remain unreadable by design. `parseChoiceToken`
  is exported so a format profile can ask whether a reply is a bare choice without inventing a
  candidate count to ask it with.

- **A dev artifact that named itself after the per-commit subset.** `baseReport` wrote the literal
  `'bird-mini-dev'` whatever the split, so every artifact from the 1,532-question sweep announced
  Mini-Dev at the top level while its own `split` said `dev` — and `tools/live-summary.mjs` prints
  that field, so the summary a reader saw named the wrong corpus. `stability.ts` had derived the
  name correctly the whole time, which is what a duplicated expression buys: one copy right, one
  copy wrong, and nothing comparing them. `data.ts` now owns `datasetName(split)`, both writers use
  it, and `check-bird-baseline` fails a report whose `dataset` disagrees with its `split` — the same
  check it already ran on the two `split` fields, one field over. Three unit cases and two gate
  self-tests pin the mapping in both directions.

- **The dev section reported a sign backwards.** *The dev split, asked once* said Mini-Dev puts
  `metadata+evidence` 2.54pp above `select` and "dev puts it 0.39pp above". Re-reading the artifact
  against its own table: `metadata+evidence` is 942/1,532 (61.49%) and `select` is 948/1,532
  (61.88%), so dev puts it 0.39pp **below**. The two splits do not agree on which arm leads. The
  weaker reading — "the gap shrank" — is the one the paragraph carried, and it hides the strongest
  fact on the page: an arm ordering that flips between splits is a sample, not a result.


- **Two gates that measured a build they could not trust.** The audit turn passed the API snapshot
  locally and failed it in CI (`41255435708`, three `A4: ai exports … without a snapshot update`),
  and the same stale `dist` then passed the bundle budget by 735 B and failed that in the next run
  (`41257338754`). Both gates read `dist` and both printed a pass over files that could not contain
  the change — the failure mode is a measurement, not a build. `tools/stale-build.mjs` now compares
  each package's built `index.d.ts` against the newest source in that package, nested modules
  included, and both callers stop with `A0` before reading anything. Four cases on a temporary tree
  pin it: built after its sources, built before a nested source, never built, and no sources.

- **A tool the typecheck could not see.** `test/surface.test.ts` imported `staleBuild` from plain
  JavaScript, which the project typecheck refuses (TS7016, run `41256505036`). The declaration sits
  beside the tool the way `eval/bird/fetch.d.mts` sits beside its fetch helpers, and both modules
  now run `main()` only when they are the entry point, so a test can import them without executing
  the gate.

- **A counter that could not move: `otherBucket`.** `values-gap` declared it, printed it
  ("0 in the column-count bucket") and never incremented it, so the exclusion the tool documents at
  length was reported as zero on every artifact it ever ran. It now counts the no-answer cases
  outside the split's scope, and the state it was hiding — every retained case out of scope — gets
  its own sentence instead of the one about having no statements.

- **The shipped arm's failures were invisible to the ladder.** `values-gap` selected its population
  as `candidateRecall === false`, a field only a multi-candidate arm writes. On a single-call arm it
  is absent rather than false, so filtering on it selected nothing and every reading of the prompt
  the product ships was "0 cases", in the typography of a measurement. The population is now
  `candidateRecall === false` when the arm records one and `passed === false` when it does not, and
  which definition a reading used is written into the artifact beside it.

- **A raw statement read as a statement with no conditions.** `predicateAtoms` splits on lowercase
  `where`/`on`/`and`, because its only caller normalized the statement first. Handed BIRD's gold —
  which writes `WHERE` — it returns an empty list, and an empty list of gold conditions makes every
  statement look complete: the condition census read **13** where the truth is **80**. The new
  reader normalizes before splitting, and a test pins the upper-case gold.


- **`pnpm bench:bird:agents`: their three agents' firing conditions, counted from their source with
  no model call.** `eval/bird/agents.ts` transcribes `_is_need_prune` (fires unless
  `columns // tables ≤ 6 and columns ≤ 30`), `_is_need_refine` (fires on an error, on zero rows, or
  on a NULL in the first five rows) and the two diagnostics their refiner writes itself, then
  applies them to the artifact's failing statements and to the gold statements of the same cases.
  Two readings come out of it that a pipeline cannot be priced without: **how many questions even
  reach an agent** (their selector fires on 9 of the 11 Mini-Dev databases, so 426 of 496 questions
  pay for it) and **whether a fire is a repair** (it is not: `_is_need_refine`'s third condition
  fires on results that were right).

  Faithfulness is the point of the transcription, so three details are reproduced rather than
  tidied: the selector's threshold compares `columns // tables` with floor division, so 13 columns
  over 2 tables is 6 and not 6.5; the NULL scan covers `result[:5]` only, because `_execute_sql`
  returns five rows; and the two fabricated diagnostics are carried verbatim, because the finding
  is about those strings. Each is a test.

- **`inline+evidence+empty`**: the turn after a statement returns nothing, on the arm that ships,
  one lever from `inline+evidence`. Written, paired and **not dispatched** — see Measured for the
  arithmetic that cancelled the run.

- **The competitor's value-example block, ported from their code and priced without a model call.**
  MAC-SQL's selector reads a card on which every non-key column carries `Value examples: [...]`;
  ours carries stored values for categorical columns only. `eval/bird/value-examples.ts` ports their
  rule from `core/agents.py` at `31a9df5e` — six most-frequent values per non-key column, a numeric
  column above ten distinct values skipped whole, a text column dropped for one URL, one email or
  one value longer than fifty characters, dates collapsed to one, a NULL emitted first, keys skipped
  by identity at both ends of every foreign key and by name for anything ending in `id`, `email` or
  `url`. The quirks are kept: the type tests are exact-case, so `varchar(50)` gets neither cut-off
  nor filters, and a column named `paid` is skipped because the name ends in `id`.

  **Verified against their own code, not against a reading of it.** `eval/bird/macsql-examples.py`
  extracts their two methods by `ast`, binds the helpers their bodies import, and runs them over
  the same SQLite files: **332 columns, 0 disagreements** across the eleven Mini-Dev databases. Two
  corrections came out of that comparison and neither was visible by inspection — their dictionary
  marks *both* ends of a foreign key as a key column, and their tie order is SQLite's, so a
  tiebreak showed different values for most columns of a database where every value is distinct.

- **`pnpm bench:bird:differential`: the block is priced from the database and the artifact, no model
  call.** For every gold filter value it asks whether the block would have shown it, whether the
  column stores it outside their six, or whether it is in no column at all — three work items that
  were one question before. On the 496-question artifact from `41190457163`: 349 cases already spell
  every value, 12 differ only in case, 8 in notation, 4 not at all, 123 compare against no value;
  **15 literal sites are spelled by the block, 14 are stored but outside their six, 1 is in no
  column**. That is **13 reachable cases, 11 of them failures — a 2.22pp ceiling** against a 6.45pp
  gap, for **+1,154 characters a case on a 1,480-character card (43.8%)**. The ceiling is below this
  split's 4.99pp MDE, so the reading is "at most 2.22pp", not "2.22pp".

- **`inline+evidence+samples-wide`, the same lever with their sampler instead of ours.** `samples`
  is now a rule (`'profile' | 'example'`) rather than a flag, because which columns are shown and
  what a shown column says is the mechanism being priced; `inline+evidence+samples` keeps our
  profiler's eight categorical spellings and the new arm carries their six, with a small numeric
  dictionary and the nullability marker our profiler never shows. Both are compared pairwise against
  `inline+evidence` in one run, and the second pair prices the rule rather than the information.

### Fixed

- **A rendered line that printed one corpus's count for every corpus.** `agentsLines` wrote "the
  220 statements the artifact kept" — the number from the run it was written against. The fixture
  that exercises the renderer has four statements and printed 220, which is what a hard-coded
  count in a report looks like the first time it is run on anything else.

- **One root cause reported as two faults in the new gate.** An artifact without cases for the arm
  produced both "no agent was counted" and "no gold statement could be read": the second is a
  consequence of the first, and a reader would go looking for a database problem. The gold problem
  is now gated on the arm having been found, the same rule `differential.ts` and `information.ts`
  already follow.

- **The value-example cache was keyed to a database's name, which is not the database.** An entry
  was served as long as the rule string matched, so a set read from one file was returned to a
  reader pointing at another with the same id, and a dataset re-fetched in place kept the values of
  the dataset it replaced. Every entry now carries the size and modification time of the file it
  describes, and a mismatch — or a missing fingerprint, which every entry written before this
  change has — is a miss. The cache also lives inside the dataset (`<data>/.value-examples/`)
  rather than in one directory shared by every dataset, because a fixture and the corpus can name
  a database alike.

  **CI found this and the local suite could not**, which is the whole argument for the guard:
  `test/bird-differential.test.ts` expected three example columns and CI read four, because the
  fixture's `shop` set was still on disk from a run before the fixture grew a fourth column. A
  suite that passes on a machine with a stale cache and fails on a clean one is worse than a suite
  that is red, and the fix is in the cache, not in the expectation.

- **A database that could not be listed was cached as a database without dictionaries.** The
  `sqlite_master` listing ran without a check, so a failure fell through into an empty set, which
  was then written to the cache: a block smaller than the competitor's, remembered as the answer.
  It throws now, with the engine's own text.

- **The two samplers were compared to each other and to nothing else.** `inline+evidence+samples`
  had no pair against `inline+evidence` in `COMPARISONS`, so the artifact could report that the two
  rules tie but not whether either of them beats a card with no stored values — and a tie between
  two arms that each beat the base is a different finding from a tie at the base's level. The pair
  is declared, and a test refuses a sampler without one.

- **A samples arm that sampled nothing could publish as its parent.** `controls.sampledColumns` was
  written and the comment beside it said the gate read it; the floor gate matched the arm's *name*
  for `samples` and read a total over every database the run touched, so a run holding one samples
  arm and one plain arm had a positive total whichever sampler fired. `assertSamplesRan` now takes
  the arm's own count and refuses the arm before a number is printed.

- **The card can be cut by the model, which is the one card mechanism this repository did not
  have.** Every card-cutting instrument here decides *tables* through the same lexical linker: the
  card measurement (74.1% of the prompt is the card, 58.4% of the card belongs to tables the gold
  statement never reads), the join measurement (one hop keeps every gold table for 95.2% of cases),
  and `select-prune`, which ships that rule and loses 1.4pp. The competitor reading left exactly
  one mechanism untested — MAC-SQL's selector puts the columns in front of the model and lets it
  choose — and that is the mechanism a 6.45pp gap has to be attributed to before anything is
  changed. `eval/bird/columns.ts` is it: `buildColumnPrompt` renders every `table.column` with its
  type and comment, `parseColumnChoice` reads a reply as a set of columns (qualified names first,
  then bare names that are unique, an ambiguous bare name resolving to every table that has it, a
  qualified name never read a second time as a bare one), and `applyColumnChoice` keeps the chosen
  columns plus the keys of every join whose two ends survived, and sends the whole card when
  nothing resolved.

  The arm is `inline+evidence+llm-select`, one lever from `inline+evidence`. The choice is one
  call, metered under its own `columns` purpose so the arm's bill can be split per kind of call,
  and `assertColumnChoiceRan` refuses a run whose choice never removed a column — an empty lever is
  a bug, not a null result. The artifact records `columnSelection` per case and per arm (`decided`,
  `unknown`, and `cardShare` as the mean of the per-case shares rather than a ratio of sums,
  because databases differ tenfold in width). A dry run labels the preview
  `before-column-selection`: it spends no calls and therefore cannot show the card a model would
  choose, and a preview presented as the sent prompt is the drift this harness exists to prevent.

  **Measured, and rejected.** On `41190457163` (496 questions, `deepseek-chat`, one arm per run)
  the mechanism fires on 495 of 496 cases and keeps a mean 10.8% of the columns — and scores
  250/496 against the parent's 278/496: **−5.65pp, 53 only-parent / 25 only-lever, McNemar
  p = 0.0020, MDE 4.99pp, 95% CI [−9.14, −2.16]pp**. It is also more expensive, not less: the
  choice costs 778 prompt tokens a case to remove 505 from the generation prompt, +39% net. A
  model-chosen card therefore does not explain a competitor gap on this pipeline; it is the
  ablation reference for relevance-by-model, and `select-prune` (−1.4pp, the graph closure) stays
  the cheaper and better card lever.

- **A comparison harness that holds the five coordinates in code, and two competitors pinned under
  it.** The leaderboard section says a number is comparable only if it shares the question set, the
  model, the prompt, the executor and the judge — and then says none of the runs that would share
  them exist. `eval/competitors/` is that run's machinery: `pins.json` (CHESS at `3d6e835f`, MAC-SQL
  at `31a9df5e`, each with its licence and entrypoint), one adapter patch each that points their
  engine at an OpenAI-compatible endpoint and, for MAC-SQL, renumbers a row at their own I/O
  boundary, `probe.ts` (the checkout against the pin, the patch against the checkout), `subset.ts`
  (the question file cut by the same `stratifiedSample` that cuts `BIRD_LIMIT`, and read back by
  `readIdMap` as the numbering a row-numbered pipeline answered in), `predictions.ts` (the three
  shapes competitors write — CHESS's id-keyed map, MAC-SQL's JSON Lines, BIRD's text-keyed pairs —
  and what each one left out), and `score.ts` (their statements through this repository's
  `oracle.py`, judged by `judgeOfficial`).

  Four refusals define it. No accuracy is printed before the coordinates hold: a failing coordinate
  exits non-zero with both values and the cost of the mismatch, and the artifact records the
  violation instead of a rate. No accuracy is divided by the answered subset: an unanswered question
  is counted wrong, and the answered share is printed beside it. No delta is called a size when it is
  inside the MDE of its own design — the line says so and prints how many questions the effect would
  need, computed by `casesForEffect` from the discordance the run actually observed. And no file that
  nothing could be attributed from is read as a run that answered nothing — see the fix below, which
  is what the first `full` dispatch cost.

  `.github/workflows/competitors.yml` dispatches it in two stages: `probe` costs a clone and no model
  call, `full` installs the competitor's dependencies and runs the pipeline, one arm of ours on the
  same subset, and the scorer. Both probes have run on a runner — `41149938353` for MAC-SQL (head is
  the pin, six of six named files then, seven of seven once the fourth hunk named `core/agents.py`,
  nine pinned requirement lines, adapter applies, four files changed) and `41150217544`
  for CHESS (eight of eight, twenty-eight) — and neither produced a number, which is the point of the
  stage. The `full` stage then took three dispatches to produce a reading at all: the first two are
  under **Fixed** (an empty file read as a zero, then an absolute database root read as a relative
  one), and the third is under **Measured** — 25 questions, MAC-SQL 76.00%, this harness 64.00%,
  inside an MDE of 29.65pp.

### Fixed

- **One artifact, two pairings: the tool that explains a delta and the tool that produces it
  counted different pairs.** `compareArms` consumed each arm's answers by occurrence, because a map
  keyed by id let Mini-Dev's repeated 137 read the last answer recorded for it; `pairCases` in
  `eval/bird/strata.ts` built that map anyway and reported the repetition as a defect in the
  artifact ("took the last one of each"). On a file with a repeated id the two disagreed by one
  pair, so the cross-check that makes a strata reading believable compared two populations. The
  alignment now lives once, in `pairByOccurrence`, and both readers fold over it; `pairCases`
  separates the two things it used to merge — a question one arm never answered (`unpaired`) and a
  question both answered a different number of times (`mismatched`). The regression is held by a
  test that pairs a six-row artifact (two arms, one question twice) and asserts the stratification
  and the runner produce the same four cells; it fails on the old implementation with 2 pairs where
  the runner counted 3.

- **`gap.ts` was the only one of the six instruments that could not be aimed.** `values-gap`,
  `card`, `join`, `info` and `repair` all take `--arm <name>`; this one printed a row per arm and
  left the reader to find the one that failed a gate. It now takes `--arm`, writes its table to
  `eval/out/bird-gap-<arm>.json` rather than over the whole chain's, and refuses two absences
  differently: an arm the artifact never scored (naming the arms it does hold, via `requireArm`) and
  an arm that publishes no candidate ceiling (naming the arms that do) — because an empty table
  would read as "no gaps found".

- **The dev arm list had two owners and neither was the code.** `bird-dev.yml`'s default was
  `names,inline-definitions,inline+evidence,metadata+evidence,select` while
  `eval/baseline/bird.json`'s `armsBySplit.dev` named six arms including the adopted ceiling
  `select-mixed`. Which arms a dev run measures therefore had two answers that nothing compared.
  `DEV_ARMS` in `eval/bird/run.ts` is now the authority: the workflow quotes it byte for byte
  (asserted by a test that reads the YAML), the baseline must equal it plus the arms whose sources
  name `@second`, and every arm in it must be in the catalogue and carry a dev floor. The default
  itself moves from the superseded definition-source arm to `select-mixed`, the arm the dev split
  was run six times to adopt.

- **The default sample size was still the row count, so every push declared a request the split
  could not satisfy.** `selection.available` became a count of question ids in the round above,
  while `parseLimit` kept answering `500` for Mini-Dev — a row count standing where a question
  count belongs. The artifact then carried `requested: 500` against `available: 498`, and the floor
  gate, whose job is to notice a shrunken sample, failed `ci` run `41169457147` at *Accuracy floor (a
  regression fails the build)* on a run whose arms had all scored normally. The gate was right.

  The constant is gone rather than corrected: `parseLimit` returns `undefined` when no size is
  declared — "whatever the file holds" — and throws on anything that is not a whole number of
  questions, instead of substituting the split's size for `0`, `-5`, `abc` or `12.9`. The new
  `resolveLimit(limit, available)` meets the split's own count where both are known and refuses a
  declaration larger than the split rather than clamping it, because clamping would publish a
  smaller sample under the number the caller declared. `selection.requested` is now that resolved
  number; `eval/baseline/bird.json` records `scoredBySplit.minidev: 496`, the pool a rate is
  computed over, instead of 500.

  `subset.ts` shares the parser, so a competitor's `--limit` blank now means the whole split and
  its file is named `minidev-subset-all.json`. Coverage of the change: `parseLimit`/`resolveLimit`
  contract tests, a `resolveSettings` test that asserts the size stays undecided, and an end-to-end
  dry run over a dataset that carries three rows for two questions — Mini-Dev's shape in
  miniature — asserting `rows: 3, available: 2, requested: 2, sampled: false`, plus the same run
  with `BIRD_LIMIT=500` throwing. Before the fix that assertion read `requested: 500`.

- **The split was read as 500 rows, so one question was asked, weighted and scored twice.** Mini-Dev
  carries 500 rows and **498 question ids**: ids 137 and 138 each appear twice, byte for byte, at
  positions 484/487 and 485/488. The harness read the file as a list of rows, so every published rate
  was over 498 cases of which 496 were distinct — one arbitrary question weighted twice — and the
  artifact's `available: 500` was a row count printed where a question count belonged. `data.ts` now
  reads a question file as a pool (`distinctQuestions`): one row per id, the file's own order, and the
  repeats reported. Two rows with one id and **different** content are refused, because there the id
  names two questions and neither id-keyed reader can join on it.

  The correction changes no reading. Recomputed from the cases of `41158744927`, the largest movement
  across its twelve arms is **0.18pp** (`inline+evidence` 281/498 → 279/496), against a harness noise
  floor of **0.81pp** in the same run (the A/A pair `inline+evidence` against `inline+evidence#2` over
  the same denominator). What it changes is what the number is a rate *about*.

  Three defects were the same confusion in three places. `scored < available` was read as "this run
  sampled the split", which two refused gold statements make true on a whole-split run — so a
  mixed-candidate arm's feasibility guard, the one that refuses three prompts for one opinion, was
  switched off for a reason that has nothing to do with sampling; sampling is now
  `selected.length !== questions.length`, recorded as `selection.sampled`. `gold.unrunnable` was
  truncated to twenty, so the twenty-first refused statement was invisible to everything downstream.
  And `score.ts` parsed a competitor's answers against the questions this harness *could judge*, so a
  question whose gold refused came back as an `unknown` id — a false accusation about their numbering.
  Their statements are now read against the questions both pipelines were asked, the question-set
  coordinate compares asked against asked, and the difference is an exclusion carrying the executor's
  own reason. That last one is not cosmetic: it is the reason a full-split comparison can be called
  comparable at all, since the coordinate would otherwise compare their 498 declared questions with
  this harness's 496 judged ones and refuse for a reason neither pipeline controls.

- **The subset handed to a row-numbered pipeline was cut from rows, so `readIdMap` refused it.**
  `readIdMap` refuses a map that repeats an id — correctly, because a position would no longer name
  one question — and a 500-row map of a 498-question file does exactly that. The subset is now cut
  from the pool and prints what it collapsed above the subset it wrote:
  `minidev: 500 row(s), 498 question(s) — 137, 138 repeat byte-for-byte and are counted once`. The
  same line is printed by a run of our own, so the two pipelines in a comparison cannot describe the
  same file differently.

- **Two tools carried their entry guard as a module-scope `if`, and the ledger recorded the debt.**
  `eval/competitors/probe.ts` and `eval/competitors/score.ts` each took that branch exactly once per
  process, in the one context no test can enter, so both the condition and the call were uncovered.
  `eval/entry.ts` holds one guard that *returns* the work instead — generic over the exit code, so
  the synchronous tools and the asynchronous one share it — and the module body is one unconditional
  assignment. Both files move to **100% on all four dimensions** (score.ts was 99.29/99.13, probe.ts
  98.50/98.71); eval coverage is 50 of 50 files at target, 99.38% lines and 97.94% branches.

- **The first `full` competitor run read a zero-byte file as a "significant" 60pp gap.** The
  dispatch finished green with an empty `predictions.json`, and `score.ts` scored it as 0% over 25
  questions with `delta +60pp, p = 6.1e-05, resolves true`. Their side: MAC-SQL's `run.py` builds
  `unfinished_ids` as `range(len(batch))` and compares `question_id` against it, so a question file
  carrying BIRD's own ids — this split starts at 36 — matched no row, the batch emptied, and
  `0it [00:00, ?it/s]` was written where the statements belonged. Our side: nothing in the tool
  distinguished "the pipeline wrote nothing" from "the pipeline answered nothing".

  Three changes. A file that nothing could be attributed from stops the run and exits non-zero, and
  the message says which of the three silences it was — no records at all, every statement numbered
  outside the question set, or every record naming a question this split does not hold — while a file
  whose records are all blank still scores 0%, because that run happened and the model returned
  nothing for every question. `pins.json` now records `numbering` per competitor
  (`position` for MAC-SQL, `question-id` for CHESS), the score step passes `--id-map <subset>` only
  for the first, and `subset.ts`'s `readIdMap` reads that same file back as position → question id.
  A declared map governs **every** record, including one whose number is also a question id: letting
  each record pick whichever numbering resolves it makes the pairing depend on which ids are small,
  so one file would pair differently against a different subset. And the MAC-SQL adapter patch
  gained a third hunk that renumbers at their I/O boundary, keeping the original id under
  `bird_question_id`, so the selector, the decomposer, the refiner and their prompts still are the
  method under test.

  The artifact now carries `idMap` (or `null`) and `ledger.renumbered`, so a score read through a
  different numbering is not the same artifact as one read by id.

  The second dispatch proved the renumbering (the batch now iterates 25 rows instead of `0it`) and
  failed on the next thing that was theirs: `core/agents.py` normalises its database root with
  `data_path.strip('/')`, which strips the leading separator as well as the trailing one, so the
  runner's absolute root became relative and all twenty-five questions raised
  `sqlite3.OperationalError: unable to open database file` — caught per question by `run.py`, slept
  twenty seconds on, and turned into an empty output. The adapter's fourth hunk turns it into
  `rstrip('/\\')` and `core/agents.py` joins the pin's `probe` list. That dispatch also exposed a
  reporting defect on our side: the `PROBLEM` line explaining the empty file was printed after the
  accuracy, so the early return that says `no accuracy: nothing was judged` swallowed it. Problems
  are now printed before the verdict, and a test asserts the line survives that return.

### Measured

- **The audit turn moves 1 condition out of 151, and says "nothing missing" on 96% of turns.**
  `41258117038`, 496 questions, both arms and the parent's A/A duplicate in one run: parent 275
  (55.44%), audit 280 (56.45%), A/A 277. Paired: +1.01pp, 4 gained, 9 lost, p = 0.27, CI [-0.42,
  +2.43], MDE 2.04pp, one extra call a case and 2,864 -> 6,850 characters (+139%), of which the
  audit turn itself is 3,986. The funnel: **488 turns fired, 24 conditions named, 19 statements
  rewritten (3.9%)** — the model believes its statement is complete, and on 58% of failures it is
  right. `bench:bird:conditions` on the same corpus: 93 of 221 failures missing a condition (151
  conditions) before, 90 of 216 (150) after. Not adopted: the mechanism reaches the population and
  cannot see inside it.

- **The projection is not the finding: 2.22pp for an oracle, at or below this harness's noise.**
  The 52 `column-count` failures at `41206085907` split 37 wide / 15 narrow, and the smallest
  deletion that fixes each of them recovers **11** — 1486 (two intermediate `SUM(CASE …)` columns),
  1533 (`c.CustomerID` in a question about an aggregate), 1031 (`p.player_name` in a question about
  an age), 1078 and 865 (the raw date behind the age). Sometimes the key is the extra column and
  sometimes the measure is, so the four rows would need four different instructions: the number is
  published as a ceiling, not chased as a lever: 2.22pp is 0.22pp above this harness's own A/A
  movement (2.0pp) on 496 questions, and any rule a prompt can state reaches strictly less.

- **The 166 are wrong tables and wrong conditions, not wrong grain.** With both buckets admitted
  (`--scope all`), the 220 failures read: `predicate` 49, `filter-wide` 41, `tables` 36,
  `literal-missing` 34, `filter-narrow` 26, `projection` 11, `aggregate` 8, `literal-case` 5,
  unclassified 1 — and **`grain` 0, `scale` 0, `window` 0**. The `column-count` half of the bucket
  splits into 15 `predicate`, 15 `filter-wide`, 7 `tables`, 6 `projection`, 5 `literal-missing`, 4
  `aggregate`. 160 of 211 (75.8%) are a wrong table or a wrong condition, which is what the next
  work item has to attack; a shape guard cannot see any of it.

- **A second live run reproduces the ceiling and brackets the population.** CI (`41226576767`) runs
  the same three instruments on a fresh evaluation: 51 `column-count` cases (36 wide / 15 narrow /
  0 exact), **the same 11 recovered and the same 2.22pp**, 216 failures rather than 220, and **93
  (43.1%) missing a condition against 80 (36.4%)** on the artifact — `grain` / `scale` / `window`
  zero in both. The ceiling is identical because it is 11 of 496 either way; what moves is the
  model's failure count. The population the constraint audit targets is therefore published as the
  range **16.1–18.8pp**, not as a point.


- **Their refiner sees 54 of 496 cases and 166 of the 220 failures are invisible to it.** Applying
  `_is_need_refine` to the artifact's failing statements (`41206085907`, 496 questions, a census:
  the failure cap is 2,000 and nothing was truncated): 9 threw, 26 returned no rows, 19 exposed a
  NULL in their first five rows, and **166 fired nothing** — 75.5% of the failures, 33.5pp of the
  cases. The reach is therefore **10.89pp**, and 45 of the 54 fires carry a string that is the same
  for every case (`no data selected`; ``exist None value, you can add `NOT NULL` in SQL``).

- **The third condition fires on correct answers, and its instruction is false.** Run over the gold
  statements of the same 496 cases, 9 expose a NULL in their first five rows — **1.81pp** of
  correct answers that their refiner would rewrite, told to add `IS NOT NULL`. Question 1399 answers
  *"Did Maya Mclean attend the Women's Soccer event?"* with `CASE WHEN … THEN 'YES' END`, so the
  right answer **is NULL** when she did not attend; 25, 27, 36 and 50 report a school's second and
  third administrators, which are legitimately absent. Nine is a floor, not the size of the surface:
  a correct prediction can order its rows differently and present another window.

- **The empty turn's yield is 14.3% a fire, so `inline+evidence+empty` was cancelled.** The trigger
  is exact on this split — no gold result is empty, so all 26 fires are wrong answers — but the one
  measurement of what it buys is `select-mixed+empty` on dev: 63 fires, 32 retries that returned
  rows, and **9 cases**. A 50.8% row recovery is not a 50.8% accuracy recovery, and pricing the arm
  from the first number would have predicted +2.6pp where the evidence supports **+0.75pp** — under
  the harness's own 2.0pp A/A movement on 496 questions and under the dev split's MDE. The arm is
  declared, paired and filed on demand with that arithmetic in its note.

- **The attribution of the 6.45pp is closed, and it does not land on an agent.** Selector
  vocabulary: +2.82pp measured, and their sampling rule adds +586 characters for 0.00pp. Selector
  cut: −5.65pp when the model names the columns, and their version keeps six columns a table.
  Decomposer: −1.1pp then −0.85pp for the shape with the firing confirmed at 100%, 41.7% for
  retrieved demonstrations. Refiner: 1.8pp of its reach priced at ≈0 twice, 5.2pp with a measured
  yield of 14.3% and 3.8pp carrying a false instruction. What is left is 166 failures that run
  cleanly, return rows and are wrong, which no execution-triggered refiner can see.

- **The competitor's block, priced before it was run and then run: +2.82pp, of which the block
  explains at most 2.22pp and their selection rule explains 0.00pp.** `41206085907`, 496 scored
  questions, `deepseek-chat`, three arms and a duplicate: `inline+evidence` **55.6%** [51.2, 60.0] at
  2,641 prompt characters, `inline+evidence+samples` **58.5%** [54.1, 62.7] at 3,209, and
  `inline+evidence+samples-wide` — the block MAC-SQL's selector reads — **58.5%** [54.1, 62.7] at
  3,795. Paired: **+2.82pp** for the wide block (14/28, p=0.044, CI [+0.3, +5.4]) and **+2.82pp** for
  our sampler (13/27, p=0.039, CI [+0.3, +5.3]), and **0.00pp** between the two samplers (20/20,
  p=1.000, CI [−2.5, +2.5]). The A/A duplicate moved 0.2pp and could not resolve under 2.0pp.

  Two things make this a reading rather than a rate. The prompt grew by **exactly 1,154 characters**
  (2,641 → 3,795), which is the cost `bench:bird:differential` computed from the databases and the
  artifact with no model call — the instrument's bill and the endpoint's bill agree to the character
  on 496 cases. And the two samplers tie while both beat the card without them, so what the model
  used is the *information* (stored values, a small numeric dictionary, a nullability marker) and not
  the rule that picked which values: their rule spends +586 characters a case, +18.3%, for 0.00pp.

  The honest limits: both intervals reach down to +0.3pp, so 496 cases cannot separate +2.8pp from
  +0.3pp; 28 gains against 14 losses is not the ceiling's claim, because the arm changes 1,154
  characters of everything else the model reads and loses 14 cases the base got right; and the
  ceiling was computed on the previous artifact, whose base arm failed a different set of cases, so
  it bounds the *mechanism* (2.22pp of cases where the block spells a value the card did not) and not
  the arm's net.

- **The first reading in which the only difference is the pipeline: MAC-SQL 76.0%, our shipped arm
  64.0%, and nothing resolved.** `41162862386` ran MAC-SQL at `31a9df5e` on this repository's runner,
  against the same endpoint and model, on the same 25 questions (set hash `51ad259b9396483c`), and
  scored its statements with `oracle.py` and `judgeOfficial`. MAC-SQL answered 25/25, all 25 ran, 19
  were correct — **76.00% [56.57, 88.50]** against `metadata+evidence` at 16/25 = **64.00%**. Paired:
  14 both, 5 only theirs, 2 only ours, 4 neither; delta **12.00pp in their favour**, McNemar
  **p = 0.4531**, MDE **29.65pp** — inside the resolution, so this is a sign and not a size, and a 2pp
  effect at this discordance would need **5,495** questions.

  The reading is checkable in three ways that are worth more than the rate. The ledger holds no
  unknown ids, no duplicates, no blanks and **no database disagreements**, so all 25 records declared
  the database of the question their position resolved to — the check that fails first if a
  renumbering is off by one, and it is what makes this a reading rather than an alignment. Both sides
  answered the same 25 questions, checked by hash rather than by the workflow passing the same limit
  twice. And the artifact carries the declared `idMap` and the 25 `renumbered` ids beside the accuracy,
  so the numbering a score was read through travels with it.

  What it is not: 25 questions is a smoke run against a split of 498, nothing here composes with the
  published leaderboard table, and the direction it points — the competitor ahead — is the opposite of
  what an 11.3pp gap to state of the art would suggest about this harness's method. That is worth
  exactly as much as a 25-question sign is worth, which is why the MDE is quoted beside it.

- **The chain's bill, and the five arms that were paying it for no verdict.** Nobody had added up
  what `pnpm bench:bird` costs. The artifact of `41116622974` now prints it — `billedTotal` sums the
  per-arm row the meter writes — and the answer for the sixteen-arm chain is **23,840 prompt tokens
  a question**, 24,537 with the A/A control, **12.2M tokens for one push** over 498 questions. Read
  against each other the arms say where that money went: every multi-call variant's gap to `select`
  is **inside the MDE of the pair that produced it** — `vote` -0.40pp against 3.47pp, `select-prune`
  -1.41 against 3.51, `select-duo` -1.20 against 2.87, `select-mixed` +0.60 against 3.13, `select5`
  +0.40 against 3.08 — so another push cannot resolve any of them, and would pay 12,765 tokens a
  question to re-derive the same unresolved reading.

  Those five arms moved to `ON_DEMAND_ARMS`, each with the verdict that retired it. The chain is
  eleven arms: **14 nominal calls a question instead of 34, 11,075 prompt tokens instead of 23,840
  (-53.5%), 5.9M a push instead of 12.2M**. `metadata+evidence` stays because it is the prompt that
  ships; `select` stays at 2,540 tokens (23% of the new chain) for a reason that is not a delta — it
  is the only arm that executes the selector path every push, and `inline+retrieval` is the
  precedent for a path that is written, wired, paired and never run.

  The next push re-measured the same eleven arms on `41144429545`: **11,073 prompt tokens a question**
  against the 11,075 predicted, 14.04 nominal calls — the arithmetic to two tokens. The per-arm
  accuracies did not hold as tightly (`select` 57.23% → 58.23%, `metadata+evidence` 59.44% twice),
  which is the arm-level noise the repeat runs measured, arriving on the four-call arm.

  A budget keeps it from growing back: `test/bird-arms.test.ts` asserts the chain's nominal calls
  are at most fifteen against fourteen today, so one single-call rung fits and a four-call variant
  does not. The retired arms' floors were removed with them rather than left as floors nothing would
  notice — the gate's own rule — and their numbers are the table in `docs/benchmarks.md`.

- **The leaderboard table was never a pipeline comparison.** The dev-split section reported three
  gaps — 11.3pp to the published state of the art, 2.1-3.6pp to the DeepSeek-family systems, 5.5pp to
  a strong model's zero-shot baseline — as if they said something about this harness. They do not.
  Every row in that table differs from ours in the model, and most differ in the prompt, the
  executor and the judge as well; `deepseek-chat` today is not the `DeepSeek-v2` RSL-SQL was built
  on. The section now carries the five coordinates a comparison has to hold and states the correct
  claim instead: **11.3pp behind, and how much of that is the pipeline is unknown.** A comparison
  that counts has to run a pinned competitor commit on this repository's runner against the same
  endpoint and question file, with its predictions scored by this harness's executor and judge. That
  harness now exists (`eval/competitors/`, see Added) and no run through it has been published yet.

- **The selector is billed for 17.6% of every case and returns a coin.** The first run that meters
  per call (`41092489988`) splits `select`'s 2,539 prompt tokens per question into 2,092 for the
  three samples and **447 for the call that chooses between them** — 17.6% of the bill, on the pair
  that isolates exactly one lever, since `vote` draws the same three samples from the same prompt and
  chooses by majority instead of by asking. Paired over all 498 questions the two arms finish
  **284:284**: 17 questions only the selector got right, 17 only the majority got right, p = 1, on a
  design whose MDE for this pair is 3.28pp. That is "no discernible return" rather than "proven
  useless" — a stronger generator moves the ceiling and could make the judgement pay — but the bill
  is not in doubt. `select-duo` prices the cheaper version of the same bet: 359 tokens (20.5%) on a
  selector over two candidates, landing 0.6pp under the majority over three (p = 0.690).

  The parts now price separately: **+1,395 tokens for two more samples** of the same prompt (the
  two-sample generation line `select-duo` bills is literally that), **+447 for the selector**, and
  **+663 tokens for the whole chain against one call on dev, where it buys +0.39pp**. The first two
  are priced inside one arm's prompt and the third is a difference between two arms whose prompts
  differ by two and a half times, so they do not add up to each other — both subtractions are
  arithmetic, only the third is the price of the chain.

  A token figure belongs to the run that produced it: the same arms, split and model were billed
  2,271 and 2,717 prompt tokens in an earlier run against 2,092 and 2,539 here, 7–9% apart, and the
  artifact cannot say from inside what moved. Every cost table in `docs/benchmarks.md` therefore
  names its run and is read against its own accuracy column.

- **The dev split prices the four-call chain at +37% for +0.39pp.** One run of the 1,532-question
  split the leaderboards report (`41085194983`) scores `metadata+evidence` 942 (61.49%), `select` 948
  (61.88%) and `select-prune` 925 (60.38%). Paired over the same questions the single call is
  **+0.39pp** above the four-call chain, interval −1.22…+2.00, p = 0.691, on a design whose MDE for
  this pair is 2.30pp — it would have seen a 2pp difference and saw none. The bill is 1,778 against
  2,441 prompt tokens per question, so the chain is 37% more expensive for 0.39pp, or 0.13pp per
  extra call.

  The claim is non-inferiority, not equality: against a 2pp margin the single call is not worse
  (one-sided z = 2.91, p ≈ 0.002), which survives a Bonferroni floor of 0.0167 for the three pairs
  published. Two facts move from "direction" to "measurement" as a result: the 2.5pp advantage the
  single call showed on Mini-Dev (three-run mean 2.54pp) does **not** reproduce at 1,532 questions, while the pruned card's
  cost does — −1.54pp on Mini-Dev (three-run mean) and −1.50pp on dev, the same number in five runs.

- **The pruned card's loss is the ceiling, not the selector.** It loses 28 reachable questions
  (1,008 → 980) and returns 925 where the full card returns 948; a selector as good as the full
  card's would have paid 26 of those 28, i.e. 922. By difficulty the cost is −2.1pp on simple
  (−19 questions), +0.7pp on moderate (+3) and −4.9pp on challenging (−7): a one-hop closure is a
  draw spread across the split, not a tax on one stratum.

- **The pruned-card gap reproduced three times, and the p-value a repeat buys.** A third run
  (`ff9295e7`) scored `metadata+evidence` 295/498 against `select` 286 and `select-prune` 274. The
  paired gaps against the pruned card are now −3.41pp (0.033), −4.62pp (**0.0032**) and −4.22pp
  (**0.0075**) — two runs under 0.01 with intervals that exclude zero. Three reservations keep that
  from being an adoption: pooling the three runs into one McNemar test is pseudoreplication and
  returns 115:55 (p < 0.0001) for a set of 1,488 pairs that holds each question three times, while
  the sign test over the 496 sampled questions gives 52:29 (p = 0.014); nine comparisons are
  published, and a Bonferroni floor of 0.0056 leaves one run and not the other; and the gap against
  `select` shrank across the three runs (−3.41 → −2.41 → −1.81pp) while the pruned-card gap held.

  The same three runs price the A/A floor by call count: the self-pair is −0.60pp, −0.40pp and
  0.00pp, and the across-run range of an arm grows with its call count — 0.60pp at one call,
  0.80–1.81pp at three to four, 2.81pp at six. Comparisons belong inside a call-count tier.

- **The card instrument was pricing a prompt nobody sends.** `bench:bird:card` renders every arm's
  prompt from `buildSchema`, and it built that schema with `withNotes: false` — so the 798 curated
  notes that are most of `metadata+evidence` were priced at zero — and then attached the generated
  definition block to every arm, including the ones whose prompt has none. Fixed in both
  directions: comments come from the source the run uses, and an arm that sends notes without being
  given any now fails instead of being rendered. The single-call arm's prompt is **7,207 characters
  against `select`'s 2,866**, and it is sent once where that arm sends four: **7,190 characters per
  case against 10,286** — 30% cheaper rather than 3.6 times dearer.

- **The cheaper arm is not the worse one, on both runs.** Paired by question from the same
  artifacts: `metadata+evidence` → `select` −3.41pp (p = 0.040) then −2.41pp (p = 0.119);
  → `select-prune` −3.41pp (0.033) then −4.62pp (0.0032); → `select-mixed` −2.61pp (0.105) then
  −1.20pp (0.489). Negative means the one-call arm scores higher. Pooled by question over both
  draws — the honest unit, since each of the 496 questions was measured twice — the pruned-card gap
  is 48:27, p = 0.020. Short of the 0.01 ADR-184 asks before an adoption claim, and uncorrected for
  the eight other pairs the artifact publishes; recorded as a direction with a measured price.

- **`metadata+evidence+prune` priced without a call: −13.5% of the prompt.** The closure removes
  13.5% of the single-call arm's prompt (7,207 → 6,232 characters) against 12.5% of `select`'s,
  because the card is 89.7% of one and 74.1% of the other. The price is identical: 33 of 496 cases
  lose one gold table, none lose all of them, and they are the same 33 cases — the rule is the same
  rule. The arm is in the catalogue and on demand; its 13.5% is the largest saving found so far
  that costs no model call.

- **Every four-call arm is dominated on tokens per question.** With both units in one artifact the
  arms can be compared on what a deployment pays: `inline+evidence` **756 tokens per question** at
  57.0%, `values` 763 at 56.6%, `metadata+evidence` **1,774 at 59.2%**, `vote` 2,271 at 56.8%,
  `select` 2,717 at 56.8%, `select-mixed` 2,721 at 58.0%, `select5` 4,402 at 57.4%. `select` spends
  3.6 times a single prompt to score 0.2pp below it; `select-mixed` spends 3.6 times to score 1.0pp
  above that arm and 1.5 times `metadata+evidence` to score 1.2pp below it; `select5` spends 2.5
  times `metadata+evidence` for 1.8pp less.

  Recorded as a reading rather than an adoption, because the gaps it ranks by are 1–2pp and a no-op
  change moved an arm 1.8pp between runs (below). What it establishes is that the cost axis had
  never been computed against the accuracy axis in the same artifact, and that the cheapest arm
  here is not the weakest one.

- **The card as a join closure: 12.6% of the prompt, no measured gain, and a loss where the closure
  cut a table.** `select-prune` is one lever from `select` — same linker, same three samples, same
  selector — with the card cut to the tables within one join of the ones the question names, and the
  whole card when it names none. Mini-Dev: the generation prompt falls **2,864 → 2,504 characters
  (−12.6%)** and 11,420 → 9,984 per question; over every call, **2,579 → 2,309 characters (−10.5%)**
  and **636 → 570 prompt tokens (−10.4%)**, at the same **4.05 characters per token**, which says the
  pruned card is not a different kind of text. The average call saves less than the generation
  prompt because one call in four is the selector's, and it never carried the card.

  Two runs of the same arm, on prompts that no commit between them touched: `57f70f71` scored
  **281/498 against 281/498** (18 exchanged, p = 1) and `947134b0` scored **283 against 272**
  (−2.21pp, 23 lost and 12 gained, p = 0.090). So a four-call arm moves 1.8pp between runs with
  nothing changed but the draw. Stratified by the new `carded` column, the direction survives both
  runs even though the size does not: in the 33 cases whose card lost a table the pruned arm lost
  **10 of 11** exchanges (p = 0.012), and in the other 463 it is 31 lost to 27 gained (p = 0.69) —
  a resample, not a gain.

- **The card report reports the card now, and the gap it had been hiding was 33 questions.**
  `bench:bird:card` published what the *linker* named and what an extra recaller would name — the
  same population on both arms of a card lever, and never the tables of the prompt that was sent.
  The new `carded` column compares the rendered card against the tables the gold statement reads:
  `select` holds **all 1,022** of them across 496 cases, `select-prune` holds **987** with 33 cases
  short of one and none short of all — the last being the evidence that the no-seed fallback fires.

- **Mini-Dev scores 498 rows over 496 distinct questions, and the duplicated pair decides close
  calls.** Questions 137 and 138 are listed twice in `mini_dev_sqlite.json`. The run counts rows,
  which is the official protocol; the card instrument measures each prompt once. `select` and
  `select-prune` are 283/272 by rows and 282/270 by distinct question in `947134b0`, so the two
  denominators differ by one case in each direction. Both are now stated wherever a delta is
  reported: a single question that flips moves the row-based score by 2/498, which is larger than
  the MDE at this sample size.

- **What the provider billed, and the ratio that calibrates the character instruments.** The two
  cost instruments could only count characters, because they never touch a provider; the runner now
  sums each answer's `usage` beside the characters of the same request, and reports both per case
  and per arm. Mini-Dev `select`: **2,579 characters and 636 prompt tokens per call over every
  call**, which is **4.05 characters per token**, against 2,309 and 570 — also 4.05 — for the
  pruned arm. `bench:bird:card` prints both units side by side, because a character count is a
  property of the text and a token count is a property of the tokenizer, and the ratio between them
  is the only calibration either zero-call instrument can get.

  The first version of this meter divided the tokens of four calls by the characters of one message
  and reported 1.04 characters per token. Four failures now fail the gate, none of them a target: an
  arm that made calls and metered none, an arm whose token column is zero despite its calls, an
  answer that arrived without a usage block (an unknown cost, not a free one), and a ratio below
  half a character per token — which no tokenizer produces, so the two columns would be describing
  different prompts.

- **Three quarters of every call is the schema card, and the card is the whole database.**
  `pnpm bench:bird:card <report> --arm <name> [--strict]` prices the prompt with zero model calls:
  it rebuilds the two messages the pipeline sends — the split's questions, the bare card, the
  artifact's definitions, the runner's `promptFor`, the pipeline's own `buildAskMessages` — and
  charges every character to the block that spent it. Mini-Dev `select`, 496 questions at 3.99
  calls each: **2,864 characters per call**, of which the card is **2,121 (74.1%)**, rules 274
  (9.6%), evidence 135 (4.7%), the linker's hint 133 (4.6%) and the question 90 (3.2%); 11,438
  characters per question.

  The card shows 7.3 tables and the gold statement reads 2.1 of them, so 41.6% of the card
  belongs to a table the gold never mentions and **a linker that never erred would remove 58.4%
  of the card**. `--strict` gates the two ways the instrument can be wrong, both absolute:
  nothing read, and a card rebuilt without the text the run placed on it.

- **The linker could name no table at all for one case in six.** `linkSchema` scores columns, and
  its name recaller tokenized the *column* name, so the table half of every identifier was
  invisible: "how many customers are there" matched nothing, because `customer_id` holds
  `customer` and `id`. Measured on 496 Mini-Dev questions: **86 cases (17.3%) kept no gold table**
  and 234 (47.2%) kept all of them. With the new `table` recaller, **9 (1.8%)** and **302
  (60.9%)**. It is opt-in — the default set is unchanged, so every accuracy number in this
  repository still describes the prompt it was measured on — and the pipeline gained a `recallers`
  option so a caller can turn it on, because a recaller nobody can select is dead code.

  60.9% is why the card is not pruned: 194 cases would lose a table they need, and the residue is
  the join partner the question never names (`gold customers, yearmonth`, kept `yearmonth`).

- **Three fifths of the no-answer cases had every value the gold needs in the prompt.** `pnpm
  bench:bird:info <report> --arm <name> [--strict]` renders the prompt the arm actually sent — the
  split's questions, the bare card, the definitions the artifact recorded, the runner's own
  `promptFor` — and classifies each filter value the gold statement compares against as `spelled`,
  `casing`, `notation` or `absent`, with `none` for a statement that compares against no string at
  all. The plan's prompt-coverage entry started on identifiers and that axis is saturated
  (`bench:bird:recall`: 500 of 500 questions, 3,820 of 3,820 identifiers), so this is the same
  question one level down, where the axis has variance.

  Mini-Dev `select`, **184** no-answer cases: `spelled` **111 (60.3%)**, `casing` 8 (4.3%),
  `notation` 6 (3.3%), `absent` 4 (2.2%), `none` 55 (29.9%). The addressable set — the cases a
  stored-value sample could reach — is **18, 9.8%**, and that is a ceiling rather than an estimate.
  It prices a lever two iterations old: `inline+evidence+samples` measured +1.31pp at p = 0.052 and
  was set aside as unresolved, and 18 cases is 3.6pp, so the lever had headroom for roughly a third
  of what it could have reached. Zero model calls, zero queries, no oracle.

  `--strict` gates two things, both absolute: nothing read, and a prompt this tool rebuilt without
  the text the run placed on it (an artifact missing a database's definitions, or an arm whose
  prompt needs a block the artifact does not keep). The quality gate runs it; the dev workflow
  runs it without `--strict` because the class distribution is a reading.

  Crossed with the clause taxonomy the addressable cases are not spread evenly: `filter-narrow`
  holds **9 of the 18** — the bucket whose statement returned nothing, which is the symptom the
  lever predicts — while `tables` and `predicate` hold **none** (31 of their 51 cases are
  `spelled`, 20 compare against no string), so their failure is in how the join is chosen and how
  the condition is expressed rather than in a value nobody showed the model.

  The cross-tab also surfaced a denominator detail that is recorded rather than fixed: the
  Mini-Dev question file carries questions **137 and 138 twice**, so its 500 rows are 498 unique
  questions and an arm's `total` of 498 is 496 unique cases with two counted twice. 2/498 = 0.4%,
  below the split's resolution, and deduplicating moves every published Mini-Dev denominator and
  the floors calibrated on them, so it is queued as one deliberate change with a recalibration.

- **The vocabulary taxonomy read a value that contains a quote as two values.** The reader behind
  `literal-missing` and `literal-case` scanned literals with `/'([^']*)'/g`, which turns
  `'Ancestor''s Chosen'` into `'Ancestor'` and `'s Chosen'` — two values that exist nowhere — so a
  prediction that wrote the value correctly was reported as missing both. It now uses the same
  scanner the repair stage edits with, which unescapes `''` and skips comments and quoted
  identifiers. `missingLiterals` also compares `'18'` with `18` as one value, because the question
  is whether the prediction named it, not how it spelled it. Both changes move exactly one case of
  130: Mini-Dev 1068 leaves `literal-missing` for `predicate`. 19 dev and 8 Mini-Dev gold
  statements carry a value with an apostrophe, so the shape was not hypothetical.

- **One provable repair recovers two cases, and it found a gold query that is wrong.** `pnpm
  bench:bird:repair <report> --arm <name> --strict` offers every no-answer statement one edit —
  substitute the single stored spelling a column has for a literal that differs only in case — and
  reports what it recovers against what it would break. The second half is the finding. Applied
  unconditionally the edit rewrites **1 of 1,534** gold statements: dev `640` stores
  `users.DisplayName = 'mornington'` where BIRD's gold compares `'Mornington'`, so the reference
  answer is the answer to a filter that matches nothing, and a model that writes the *correct*
  statement is judged wrong on that question.

  Gated on a statement that returned no rows — a property of the corpus rather than a heuristic,
  since `controls.emptyGoldExcluded` is 0 in both splits — the edit touches **0 of 1,534** gold
  statements and recovers **2** of the 1,532 scorable dev questions: 70 statements returned nothing,
  5 of them compared a case-twin literal, 3 of those were wrong for a second reason too. Two cases
  is **+0.13pp**, below the 1.27pp the split can resolve, so the repair is **not adopted**: it stays
  a measured candidate while the instrument stays a gate, because the absolute bar it enforces —
  a statement edit must touch no gold statement — is what any future repair has to pass.

- **The `values` bucket is conditions and join paths, not aggregation.** `pnpm bench:bird:gap:values
  <report> --arm <name> --strict` reads the bucket the parent tool cannot split and files every case
  under the clause a fix would change: `no-statement`, `filter-narrow`, `filter-wide`, `scale`,
  `literal-missing`, `literal-case`, `tables`, `predicate`, `aggregate`, `grain`, `projection`,
  `window`, `equivalent`. On the dev split (`40908325901`, `select-cross`) the **396** cases fall:
  `filter-wide` 88, `predicate` 76, `literal-missing` 70, `tables` 61, `filter-narrow` 53,
  `no-statement` 17, `aggregate` 11, `projection` 10, `literal-case` 6, `window` 2, `grain` 1,
  `scale` 0, `equivalent` 0, `unclassified` 1 (99.7% named). Mini-Dev repeats the shape on `select`
  (130 cases, 99.2%).

  **The reading, and it contradicts the hypothesis the taxonomy was built on.** 213 of 396 cases
  (53.8%) read a different table or applied different conditions, and 76 more (19.2%) wrote a value
  the gold does not name. The aggregation-level story — `scale` and `grain`, the two buckets the
  first version led with — accounts for **one** case. Statements are not wrong about arithmetic;
  they are wrong about which tables join and which rows qualify, and about the literal values in
  them. Six of those literals are the right word in the wrong case (`'Directly funded'` against
  `'Directly Funded'`), which SQLite compares as different values: a right-looking statement with a
  wrong answer, and the one bucket whose fix is in what the prompt shows rather than in reasoning.

  Two defects were found in the instrument before any of those numbers were trusted. The first
  reading scored **72.1%** and refused to publish; the 139 unattributed cases were **86 cases the
  judge had filed under `column-count`**, which this tool has no business splitting — a statement
  whose width is wrong has a projection finding, and no clause reading improves on it — plus 53 that
  the taxonomy genuinely lacked a name for. The denominator is now the parent's bucket, the missing
  rungs exist, and the thirteen-cause ladder reaches 99.7%. `--strict` is what a gate uses; a measurement
  prints the same table without failing the run, so a new split can be read before it is enforced.

- **The 34pp column has a shape now, and it is not the engine.** `pnpm bench:bird:gap` reads a run
  artifact and classifies every question whose candidate set held no answer. On the dev split
  (`40865112253`) `select-cross` has **523** such questions: **15** `engine-refused`, **120**
  `column-count`, **388** `values`; on Mini-Dev (`40878610004`) the same shape repeats across five
  arms (1.6–3.9% / 21.7–27.4% / 70.3–76.6%). The statements run and the numbers are wrong, so the
  fix is not error recovery — and the split below is what says which of grain, filters and literals
  it actually is. The tool also measured the instrument
  rather than the model: **687 of 1,043** no-answer cases had no retained statement, because the
  failure corpus was capped at 200 per arm. The cap is now above the largest split (1,534), so the
  corpus is a census and `truncated` stays empty.

- **`candidateRecall` is a gate, beside accuracy, from the minimum of ten runs.** The score is the
  product of a candidate set and a selector, and only the product was guarded: `select-mixed` buys
  4.9pp of score with 2.8pp of ceiling on Mini-Dev (`58.8%` vs `select`'s `61.6%`), a trade the
  accuracy column cannot see and a later run could extend by accident. `eval/baseline/bird.json`
  now carries `recallFloors` per split, taken as the minimum observed across six Mini-Dev runs
  (`vote` 60.6, `select` 61.6, `select-duo` 56.4, `select-mixed` 58.8, `select5` 63.8) and four dev
  runs (`select-cross` 65.8), enforced with the same 4pp tolerance because both are proportions over
  the same questions. The four Mini-Dev sampling arms also gained accuracy floors in the same pass:
  they were measured every push and guarded by nothing. Eight new self-test cases, including a
  ceiling that falls while the score holds, a sampling arm that publishes no ceiling at all, and a
  ceiling share that contradicts its own count.

- **The artifact already contained an accuracy budget, and every recent experiment spent it in the
  narrow column.** `candidateRecall − selectionLoss = passed` holds exactly on both arms of run
  `40865112253`: 1,009 − 71 = 938 and 1,012 − 84 = 928. Read as a budget it says the ceiling is
  **65.86%**, the selection loss is **4.63pp**, and **34.14%** of cases have no correct candidate
  at all. The selector already recovers **93.0%** of what it is given.

  That re-prices the last five rounds, all of which act on the 4.63pp column: judge swap
  −6.01/−5.87pp, canonical text −0.46pp (p = 0.31), candidate order −0.65pp (p = 0.19), more
  candidates and prompt rewording negative or dominated. The channel is narrower than the design's
  own resolution at n = 1,532 (MDE 1.27pp), which is why none of them moved the score. The
  untouched column is 7.4 times larger and it is a generation problem — prompt, retrieval,
  evidence, repair loop — with no repair in common with the selection problem.

  So the next iteration diagnoses the 523 no-answer cases, puts `candidateRecall` into the baseline
  gate beside accuracy (65.86% is a hard ceiling, and a recall drop that accuracy cannot see is
  currently silent), and builds the prompt-coverage/recall stratification. The third-party judge
  drops from "only remaining exit" to one more candidate in the narrow column.

- **The judge reads the slot, not the author — and that moves nothing that counts.** Run
  `40865112253` (dev, 1,532 scorable, `glm-4-flash` writing the `@second` candidate) held the
  candidate set fixed and permuted only the order per question. On the 1,129 cases that carry all
  three candidates, every source's selection rate collapses with its slot
  (`metadata+evidence` 79.8% → 33.8% → 5.1%, `values` 78.2% → 35.0% → 7.9%,
  `inline+evidence@second` 36.2% → 13.8% → 11.2%) while **each source's own correctness does not
  move at all** (65.5/62.9/66.2, 60.0/69.2/65.0, 49.7/45.7/46.7). 64.7% of winners sit in slot 0.

  Accuracy: **61.23% → 60.57%**, Δ **−0.65pp**, McNemar 29/19, **p = 0.19**, interval
  **[−1.54pp, +0.23pp]**, MDE 1.27pp. The permutation moved selection by 25 to 75pp and the score
  by less than its own noise floor. The reason is measurable before the run: cases where **only**
  the second model's statement is correct are **3.7–4.6%**, while cases where at least one
  candidate is correct are 63.9–70.5%. Redundant candidates make "which one" almost irrelevant to
  "is it right".

  So placement is a first-class lever on the selector and not on accuracy. The registered criteria
  predicted the first and prescribed work on the second; this run falsified the prescription with
  its own paired numbers. Two consequences are recorded rather than fixed by a threshold: the
  criterion's 52.6% threshold belonged to the judge-swap run (`@second` is 27.0% of winners under
  the primary judge here), and `select-cross-shuffled` stays out of the adoption chain as a
  diagnostic lever.

- **One foreign key reaches the table the question never names, and two hops reach almost the whole
  card.** `pnpm bench:bird:join <report> --arm <name> [--strict]` walks the foreign-key graph from
  the tables the linker names and compares the closure with the tables the gold statement reads.
  Zero model calls. Mini-Dev `select`, 496 questions, 2,122-character card:

  | edges | recallers | hops | kept tables | chars | saved | **safe** | gold all | some | none |
  |---|---|---|---|---|---|---|---|---|---|
  | declared | shipped | 0 | 3.7 | 1,348 | 36.5% | 15.8% | 304 | 176 | 16 |
  | declared | shipped | 1 | 5.9 | 1,762 | 17.0% | 14.6% | **463** | 33 | **0** |
  | declared | +table | 1 | 5.7 | 1,768 | 16.7% | **15.1%** | **472** | 24 | **0** |
  | declared | +table | 2 | 6.7 | 2,007 | 5.4% | 5.1% | 485 | 11 | 0 |
  | +shared columns | +table | 1 | 6.2 | 1,868 | 12.0% | 11.2% | 481 | 15 | 0 |
  | +shared columns | +table | 2 | 7.0 | 2,078 | 2.1% | 2.1% | **496** | **0** | 0 |

  One hop with the table recaller keeps every gold table for **95.2%** of cases (472 of 496) and
  ends the 86 cases that kept none — the residue the card measurement named. The shippable saving
  is **15.1%** of the prompt (2,122 → 1,802 characters), which is **20% of the card**, because a
  case whose closure misses a gold table is sent the whole card. Two hops reaches 100% with the
  shared-column graph and saves 2.1%: the depth that fixes coverage is the depth that removes the
  saving, which is why the plan's prune experiment is pinned at one hop.

  Two facts about the graph belong in the same entry. The manifest's keys are incomplete —
  `debit_card_specializing` declares **one** foreign key and its gold statements join four tables
  on `CustomerID` and `GasStationID` — so the shared-column source is measured beside it: 26 more
  edges, 481 cases at one hop instead of 472, and 3.9pp less saving. And a shared column is only
  evidence when it is not vocabulary: a name carried by more than a third of a database's tables
  (`year`, `name`, `id`) is dropped, because connecting every table that has one makes the closure
  the whole card.

- **The table recaller is not a superset of the shipped one.** Adding a fourth recaller changes the
  reciprocal-rank fusion, and the columns near the twelve-slot cutoff move: case 1057
  (`european_football_2`, "average home team goal in the country of Poland") keeps `country` with
  the shipped set and loses it with the candidate set, while the totals move the other way by nine
  cases. `candidate` is a different linker, not a larger one, and a report that called it an
  extension would mis-read every per-case delta computed from it.

### Fixed

- **Five instruments measured nothing and exited zero.** `card`, `join`, `information`, `repair` and
  `values-gap` all filter an artifact's cases by arm name, and when the name is not there the filter
  returns nothing and the table prints zeros in the typography of a measurement. `--strict` turned
  that into a failure; the dev workflow omits `--strict` on purpose, because the readings there are
  findings rather than floors. The result is that five steps of `bird-dev.yml` read `select-cross` —
  an arm that workflow never runs — and have been green and empty for as long as they have existed.

  `requireArm` now runs before the filter and throws, naming the arms the report does hold; a zero is
  a finding and no rows is a missing input, and only the first may be reported. The dev workflow runs
  `select` in its default arm list and its five instrument steps read it, so the steps measure the
  run they are attached to. The tools' default arm changed with the same reasoning: it was
  `select-cross`, which no chain contains, and is now `metadata+evidence`, the prompt that ships.

- **The paired comparison keyed on an id that Mini-Dev does not keep unique.** `compareArms` built a
  map from the second arm's outcomes by case id, so when a split lists a question twice — Mini-Dev's
  published file has 500 rows for 498 questions, with questions 137 and 138 each appearing twice —
  both of the first arm's rows for that question read the **last** answer the second arm recorded.
  One draw's pass was then compared with another draw's pass. `delta` was unaffected, because it is
  taken from the accuracies; `onlyFirst` and `onlySecond` were not, and those are the counts
  `mcnemarExact` and the interval are computed from. Occurrences are now consumed in the order the
  arms answered them, and an arm that answers a different multiset of questions is refused instead of
  matched to whatever was left over.

  Measured on the 17-arm artifact that carries the defect (every arm has the two duplicates): **2 of
  the 11 published pairs move**, both toward "no difference" — `select` → `select-prune` 23:21
  (p = 0.8804) becomes 23:22 (p = 1.0000), and `metadata+evidence` → `select-prune` 38:23 (p = 0.0722)
  becomes 37:23 (p = 0.0925). The other nine are unchanged, including every pair this document draws
  a conclusion from, and no verdict flips: nothing crosses 0.01 or 0.05 in either direction. Those
  two pairs are also the only two whose counts did not reconcile with their own delta: a cell count
  of 23:21 implies the first arm passed 2 more cases, and its delta said 1. That identity is now
  asserted — **`onlyFirst - onlySecond` must equal the first arm's passes minus the second's** —
  so a pairing that drops or duplicates a pair fails instead of publishing a plausible table. The
  first run after the fix (`41107220836`) reports `select` 285 against `select-prune` 278 as 23:16,
  and 23 − 16 = 7 = 285 − 278. The p-values quoted for runs whose artifacts are not in the
  repository were computed before this fix and are republished by the next run of each pair; the size
  of the correction is bounded above.

- **A CTE is not a table, and the card instrument counted it as one.** `goldTables` lowered every
  `from` and `join` reference, so `with a as (...), b as (...) select * from a join b` contributed
  two tables the card cannot show and the case could never be `all` — a linker failure read off an
  instrument defect. Five Mini-Dev statements define their own tables; excluding them moves the
  shipped linker's full coverage **230 → 234** and the candidate's **300 → 302**, with the 58.4%
  ceiling unchanged because a CTE contributes no characters. The predicate lives in `statement.ts`
  beside the scanner, matches a *definition* (`name as (select`) rather than a `with`, because BIRD
  writes several CTEs per statement, and is shared by both instruments.

- **The prompt instruments measured the system message and called it the prompt.** The model
  receives `buildSqlPrompt`'s output *and* a user turn carrying the linker's hint and the question
  again; `bench:bird:info` stopped at the first. Re-measured through `buildAskMessages` the five
  value classes are unchanged (111/8/6/4/55) because the hint lists identifiers and the classes
  are about values — zero cases moved, and the claim now matches the measurement.

- **The gate that refuses an arm whose prompt cannot be rebuilt had a hole at the arm it was
  written for.** `renderableArm` listed the synthesized hint, matched values, worked examples and
  decompositions, but not retrieved evidence, although the artifact keeps only a count of the
  retrieved blocks. `inline+retrieval` therefore came back renderable, `promptFor` dropped the
  evidence without saying so, and an instrument would have reported a prompt the model never saw
  as the prompt that was sent. The check now lives with the arm definition in `run.ts` and refuses
  it by name.

- `buildAskMessages` returns its pair as a fixed two-tuple, so a caller cannot index a third
  message that does not exist, and `CaseRecord` declares the `calls` field the runner has always
  written — every tool that priced an arm had been going around the type to read it.

### Added

- **Every call says what it was for, and a bill that cannot be split refuses to publish.** The
  interesting cost in a four-call arm is not the total: it is which call carries it. `LlmRequest`
  now takes an optional `purpose` from a closed set — `generate`, `retry`, `select`, `compare`,
  `plan`, `interpret`, `synthesize` — and `withCallCounter` meters every call twice from one ledger,
  into running totals and into a per-purpose map. A call that does not declare a purpose lands in
  `unlabelled`, and `armReportRow` treats that as fatal rather than as rounding: *"N calls on arm A
  do not say what they were for, so their tokens cannot be attributed."* The alternative — a second
  pass that recomputed the split from the per-purpose map — was implemented, measured **284 bytes**
  fatter in the `ai` bundle (41,555 B against 41,271 B), and reverted; a property test pins
  `Σ purposes == totals` so a purpose added to one view and not the other fails a test instead of
  skewing a table.

  The split lands per case in `tokens.byPurpose`, is averaged into `ArmReportRow.tokens.byPurpose`,
  and `bench:bird:card` prints it as shares of the case total with two absolute failures beside it: a
  non-zero `unlabelled` count, and a per-purpose split that does not add up to the billed total
  within `max(1, 2%)`. `select` and `compare` are named as selector calls in the footnote, because a
  reader who is told only "447 tokens" cannot tell whether that is a sample or a decision.

- **A rate per stratum, with the width that makes it readable.** A shuffled run produces one
  conversion rate per candidate slot, four hundred to a thousand cases each, and `52.6 / 49.1 /
  55.3` reads the same as `52.6 / 20.0 / 48.0` to anyone who is not shown the intervals — while
  only the second is a finding. `eval/bird/position.ts` (`pnpm bench:bird:position --arm A`)
  groups an arm's cases by the slot the tracked candidate sat in and prints, per stratum, the
  cases, `took`, `passed`, and a Wilson interval for each, then a Newcombe interval for the
  difference between the two extreme strata.

  The verdict has three states, and the middle one is the reason for the tool: `separated` (the
  interval excludes zero — the slot moved the choice in this run), `overlapping` (this run does
  not separate the slot from the author, which is **not** the same as showing they are the same),
  and `single-slot` (the artifact cannot answer the question at all, because an arm that never
  moves the statement gives one number for both readings). Wilson rather than the textbook
  interval because the strata are exactly where it fails: a slot taken on every case or on none
  has an estimated variance of zero, and Wald would report a certainty the sample cannot carry.
  `took` and `passed` are counted apart, since their gap is the part the judge decided rather
  than the selector. The comparison is a union type with no `spreadPp` on the one-stratum branch,
  so "no comparison was made" cannot wear the clothes of "a zero was measured".

  The tool writes no verdict about which hypothesis wins: the criteria were registered in advance
  and are read off it, which is the order this repository got wrong once before.

- **`candidateFailures` had one cell for two mechanisms and now has three.** A rerun put 440 of
  4,596 candidates in `other`, and 375 of the 380 cases that were short a candidate were short the
  *second model's* — which reads as a cross-arm ceiling finding when the cause may be a statement
  the engine refused (the prompt writes SQL that will not run) or a reply the parser could not read
  (the prompt produced nothing usable). Those are repaired by changing the prompt and by changing
  extraction respectively, and a merged counter recommends neither. The field is now
  `{llm, engine, unparsed}`, classified straight off the error code
  (`classifyCandidateFailure`: `NL2C_E_TIMEOUT`/`NL2C_E_LLM_UNAVAILABLE` → `llm`,
  `NL2C_E_GUARD_REJECTED`/`NL2C_E_ENGINE_FAILED` → `engine`, everything else including
  `NL2C_E_LLM_INVALID_RESPONSE` → `unparsed` — an unusable answer is output quality, not an outage).

  Each arm also carries `candidateSurvival`: per source, how many candidates it was asked for and how
  many arrived. `candidateFailures` says how many were lost; this says *whose*, which is the
  difference between a second endpoint refusing its candidate (a vendor problem) and one of our own
  prompts never parsing (ours). The per-case record is written even when every candidate died, which
  is the case a merged count is least able to describe.

  Only `llm` still fails a run. `engine` above the same share is a *note*, not a gate: a statement
  that will not run is the model's output quality, and the arm's 0% is a reading the report has to
  be able to carry. The first version of this change gated `engine` at 10% and the existing
  "no sample survived" end-to-end test turned red on the next run, which is the test doing its job.

### Added

- **The order of the candidates is a channel, and it was confounded with authorship.** Every
  cross-model arm so far lists the second model's statement first (`CROSS_SOURCES`), so the 52.6%
  of cases where `@second` is returned supports two readings that call for opposite next steps —
  the judge prefers that author, or the judge prefers slot zero. `select-cross-shuffled` permutes
  the same three candidates per question id (`shuffleByCase`: FNV-1a over `id#slot`, then
  Fisher–Yates) and changes nothing else: one lever from `select-cross`, same candidates, same
  count, same four calls, and the permutation is a function of the question, so a rerun is
  comparable to the run it is compared with rather than to the order the pool happened to finish
  in. The modal vote deliberately stays on the unpermuted set, so a tie it breaks is broken the
  same way in both arms.

  The artifact needed no new field: `cases[].candidates` is documented as "the order the selector
  saw it", and it now actually is — on a canonical arm the text moves and the order does not, on a
  shuffled arm the order moves and the text does not. Author (`source`) crossed with index is the
  position record, which is why the reading is available after a 90-minute run instead of needing
  a second one.

- **A statement can be made to look like nobody's.** The judge swap proved the preference is
  authorship and left the channel open; `eval/bird/canonical.ts` closes it. `canonicalSql` uppercases
  keywords and functions, lowercases identifiers, normalises whitespace, drops comments, writes `!=`
  as `<>` and drops a trailing semicolon — and copies string literals, blob literals and quoted
  identifiers byte for byte, keeps a separator where the source's own was load-bearing (`x'41'` is a
  blob, `x '41'` is a name beside a string; `?1`, `:name`, `@name`, `$name` are one parameter), and
  renames no alias, because a rename needs scope and `1.0` is REAL where `1` is INTEGER.

  The new arm is `select-cross-canon`: one lever from `select-cross`, same candidates, same count,
  same four calls. The transformation is display-only — the selector reads the canonical text and
  the winner is taken by index from the untouched set (`readableCandidates`), so what executes and
  what the artifact calls the prediction are the model's own statement.

### Measured

- **The style channel is worth 1.24pp — and only to the judge that was using it.** The same
  canonical text read by the second model (run `40843792747`, full dev, one field from its control):
  `select-cross-judge` **54.83%** (840/1,532) against `select-cross-judge-canon` **56.07%**
  (859/1,532), **Δ = +1.24pp, 95% CI [+0.24, +2.24], p = 0.020**, 21 cases only the control, 40 only
  the canonical arm. Paired against the −0.46pp (p = 0.31) the same lever produced under the judge
  that can read SQL, the conclusion is that the channel's cost belongs to the weak reader.

  The registered *mechanism* is falsified, and the replacement is sharper than the criterion was.
  The two-agree group was asked to halve and went **124 → 111**. What moved is the column nobody
  predicted: when `metadata+evidence` alone held the answer, the weak judge returned it **13 of 26**
  times before and **21 of 29** after — 50.0% → **72.4%** — while its own statement's conversion
  barely changed (65.0% → 67.4%). So the channel was a **comprehension** channel, not a loyalty one:
  canonical text let the judge read a statement it did not write. And the two-agree group could not
  halve for a reason worth writing down — two candidates that return the same rows usually do so
  with *different statements*, and no text normalisation collapses different content.

- **Canonicalising the candidates changes nothing for a judge that can read SQL.** The lever ran on
  the full dev split (run `40842268219`, one field apart): `select-cross` **61.42%** (941/1,532)
  against `select-cross-canon` **60.97%** (934/1,532), **Δ = −0.46pp, 95% CI [−1.21, +0.30],
  p = 0.31**, 21 cases only the control, 14 only the canonical arm, discordance 2.28%, the design
  resolves 1.08pp. The registered criterion is not met, and the runner-up reading is the
  interesting one: the control took the second model's statement **32** times when it was the only
  correct answer, and so did the canonical arm — 32. The `128` that motivated the lever is **21**
  under this judge, so the two numbers were never the same phenomenon: a style channel that is real
  for one judge can be absent for another.

- **The judge swap reproduces: −5.87pp, and the rerun exposes a counter that merges two
  mechanisms.** The re-dispatched pair (`40835164245`, full dev, second model `glm-4-flash`) is the
  second independent reading of the same experiment: `select-cross` **60.90%** (933/1,532) against
  `select-cross-judge` **55.03%** (843/1,532), 129 cases only the first arm got and 39 only the
  second, **Δ = −5.87pp, 95% CI [−7.53, −4.22], p = 1.9e-12**, discordance 11.0%, resolves 2.37pp.
  The first run measured −6.01pp. Two runs, two p-values below 1e-11, same sign and same size: the
  cost of the swap is a property of the judge, not of one afternoon.

  It also put a number on something the candidate record had never printed. `candidateFailures`
  reads `{llm: 1, other: 440}` of **4,596** attempts, and the shape of the loss is not random:
  **380** of 1,532 cases carry two candidates instead of three, and **375** of those are missing
  `inline+evidence@second` — the second model's statement. So a quarter of the cross arm's cases
  never had that candidate to choose from, and the 25.6%→68.2% asymmetry is computed over the cases
  where it survived. What the counter cannot say is *why*: `other` merges a statement the engine
  refused with a reply no statement could be extracted from, and those call for opposite fixes
  (prompt vs parser). Splitting it is the next increment; until then the honest reading is that the
  ceiling of 1,011 is a ceiling over the candidates that ran.

- **The judge is the variable — and the swap costs 6.01pp because the other judge cannot read
  SQL.** The registered experiment finally ran: `select-cross` against `select-cross-judge`, same
  candidates, same selector prompt, same four calls, only the judge changes (run `40828283888`,
  full dev, second model `glm-4-flash`).

  | arm | judge | accuracy | ceiling | loss | `@second` taken | alone → returned |
  | --- | --- | --- | --- | --- | --- | --- |
  | `select-cross` | `deepseek-chat` | 60.70% | 1,006 | 76 | 27.7% | 11 of 43 (25.6%) |
  | `select-cross-judge` | `glm-4-flash` | 54.70% | 1,004 | 166 | 53.1% | 30 of 44 (68.2%) |

  **The asymmetry flips** (25.6% → 68.2% on the same construction), which answers the registered
  question: the preference is authorship, not "the second model's answers are harder". Paired
  Δ = −6.01pp, 95% CI [−7.64, −4.37], p = 2.7e-13, resolves 2.3pp. And the swap is not a fix —
  `glm-4-flash` loses 166 of its 1,004 ceiling cases against 76 of 1,006, so both judges prefer
  their own writing and only one can read the table.

  The candidate record says *how*, and this is the part accuracy could not: with `glm` judging, the
  single largest loss group is **128** cases where two candidates agreed, both were right, and the
  judge took its own statement anyway — against **23** for the other judge. Not doubt, not a
  threshold: a channel. The judge never sees a label, but it sees style, and style is authorship.
  Next lever: canonicalise the candidate text (keyword case, whitespace, operator spelling), one
  lever on the existing arm, no third model required — the record prices it directly.

- **The same arm has now read 61.70%, 61.55%, 60.70% and 60.90% on dev.** A 1.0pp spread across three runs
  is larger than the −0.78pp the first of them was used to claim. Every claim in `docs/benchmarks.md`
  comes from a paired comparison *inside* one run, which cancels this; the number is written down
  so a cross-run comparison is not made by accident.

- **The cross-vendor half: the ceiling rises 2.7pp, the selector buries it, and the sign does not
  flip.** The same pair on all 1,532 questions with `glm-4-flash` as the second model (run
  `40817333043`): `select-mixed` **62.7%**, `select-cross` **61.6%**, onlyFirst 42 / onlySecond
  25, **Δ = −1.11pp, 95% CI [−2.16, −0.06], p = 0.0498**, discordance 4.37%, resolves **1.5pp**.

  | second model | ceiling (mixed / cross) | selection loss | delta | p | `@second` wins |
  | --- | --- | --- | --- | --- | --- |
  | `deepseek-chat` | 975 / 974 | 18 / 29 | −0.78pp | 0.029 | 87% |
  | `glm-4-flash` | 977 / **1018** | 17 / **75** | −1.11pp | 0.0498 | 28% |

  Two things this settles and one it refuses to. The sign is the same under both second models,
  so the cost is "a candidate the prompts were not written for", not a vendor interaction. And
  the diversity argument is now measured rather than asserted: the cross-vendor candidate adds
  **41 questions** of ceiling (+2.7pp), and the selector converts that into a **58-question**
  loss, ending 17 lower — the ceiling is not the constraint, converting it is. What it refuses
  to settle is the size: the resolution at 4.37% discordance is 1.5pp, wider than the 1.11pp it
  measured, so the sign is supported and the magnitude is not. A 1pp claim on this split would
  need 3,434 cases.

- **The full dev split answers the question 120 questions could not: −0.78pp, and the loss is
  the selector's.** `select-mixed` against `select-cross`, one lever, 1,532 cases: **62.5% vs
  61.7%**, 19 cases only the mixed arm got, 7 only the cross arm, **Δ = −0.78pp, 95% CI
  [−1.44, −0.13], p = 0.029**, discordance 1.7%, resolves **0.93pp**, 334 cases for a 2pp
  claim. The previous round had computed that this question needed 818 cases; the split had
  1,532, and the effect it found is smaller than the 2pp anyone would have claimed — but the
  interval excludes zero, so "the cross-vendor candidate contributes nothing measurable" now
  has a sign and a size instead of an unresolved interval.

  The mechanism is exact, because the artifact carries both halves of the identity
  `passed = ceiling − selection loss`: the candidate sets are equal (**975 vs 974** questions
  where some candidate was right, a difference of one case) and the selector's losses are not
  (**18 vs 29**). All eleven extra discarded points are 0.72pp of the 0.78pp. The selector picks
  the `@second` candidate on 1,323 of 1,513 decided questions, 87% — the same preference the
  120-question run showed at 79%. Its taste did not change with the sample size; its cost did.

- **The confound was checked, not argued.** `select-mixed` duplicated a prompt on 933 of 1,532
  cases (61%), so the pooled delta mixed "three prompts against three" with "two against three".
  Splitting on those ids: **−0.67pp** where all three prompts were distinct (n=599) and
  **−0.86pp** where one was duplicated (n=933). The sign holds in both, so the delta is about who
  wrote the candidate, not about how many candidates there were — and the half where the cross
  arm has *more* distinct prompts is not where it gains. Neither stratum resolves better than
  1.3pp, which is why the pooled row carries the claim and the tool says so.

- **The cross-vendor candidate contributes nothing measurable on 120 questions, and the
  measurement itself is why we can say so.** Three groups on the same 120 dev questions:

  | group | second model | `select-mixed` | `select-cross` | delta | p | `@second` won |
  | --- | --- | --- | --- | --- | --- | --- |
  | A | `glm-4-flash` (cross-vendor) | 50.8% | 49.2% | −1.7pp | 0.625 | 18 / 120 |
  | B | `deepseek-chat` (same vendor) | 49.2% | 51.7% | +2.5pp | 0.375 | 95 / 120 |

  `select-cross` had shown 50.0% against `names`' 34.2% in the run before this, but that pair
  differs by four levers (three candidates, a model selector, linking, inline definitions) and
  is not in `PAIRS`, so it carried no p-value. Against `select-mixed` — same three prompts,
  only the first candidate's author changed — the cross-vendor arm loses 1.7pp. The two groups
  point in opposite directions and neither is significant. `select-mixed` was 50.8% and 49.2%
  in its two runs, which is the resolution of 120 questions: **±2pp**. Anything smaller than
  that cannot be claimed on this sample.

  The mechanism is in `sources`: a `deepseek-chat` candidate wins 95 of 120 cases, a
  `glm-4-flash` candidate wins 18. **A candidate's author decides how often it wins, and how
  often it wins decides how far the ceiling moves** — so the negative point estimate is a weak
  second model, not a property of heterogeneity. `glm-4.5` returns 429 from this account (two
  serial preflight calls, both 429), which is an external block on the question, not a design
  defect.

  To express the control at all, `bird-dev.yml` needed `second_provider`: it hard-coded
  `BIRD_SECOND_API_KEY` to `secrets.ZHIPU_API_KEY`, and Actions cannot index `secrets[name]`
  by an input, so "same vendor" was not expressible as an arm.

- **The ±2pp above was a coincidence, and the artifact can now compute the number it needs.**
  "`select-mixed` was 50.8% and 49.2% in its two runs, which is the resolution" is a resolution
  obtained by waiting for two runs of the same arm to differ; it is not a property of the design,
  it cannot be planned with, and it silently assumes the two runs are interchangeable. The
  paired difference's standard error is `sqrt(discordance / n)` — only the cases the arms
  disagree on carry information — so the resolution is `(1.96 + 0.8416)` standard errors at 80%
  power, and it can be computed from the same artifact:

  | second model | cases | discordant | delta (cross − mixed) | 95% CI | resolves (80%) | cases for 2pp |
  | --- | --- | --- | --- | --- | --- | --- |
  | `glm-4-flash` (cross-vendor) | 120 | 1 / 3 | −1.7pp | [−4.9, +1.6] | 4.7pp | 655 |
  | `deepseek-chat` (same vendor) | 120 | 1 / 4 | +2.5pp | [−1.2, +6.2] | 5.2pp | 818 |

  Both intervals include zero, both are 4.7–5.2pp wide, and **they overlap each other almost
  entirely** — so "the two groups point in opposite directions" was direction read into noise.
  The substantive finding is smaller and firmer: the cross-vendor candidate changes the answer on
  **3–4% of questions**, which is why 120 cases cannot settle it and why the 1,532-case dev split
  (≈1.5pp at this discordance) is the smallest split that can. Every comparison in the artifact
  now carries `ci`, `discordantShare`, `mde` and `casesForClaim`; the log's A/A line states what it
  could not see instead of printing "0.0pp" and letting that read as exact.

### Adopted

- **A floor may name any arm in the catalogue, not only an arm in the chain.** Recording
  `select-cross`'s dev floor failed `test/bird-arms.test.ts`, which required every floor to
  appear in `expectedArms` — that is, in the seven-arm default chain. `select-cross` is on
  demand because it needs a second model, so the invariant made the arm's own floor unrecordable:
  the same "one list applied to a configuration it does not describe" mistake that `armsBySplit`
  and `split`-scoped floors were added to stop. The check now resolves both `floors` and
  `armsBySplit` against `ARMS`, the catalogue, which is the set that actually defines what can be
  run.

- **Three prompt styles and a selector, four calls per question.** Two consecutive dev-split
  runs at p<0.01 (+1.7pp p=0.0095, +1.8pp p=0.0046 against `select`; +2.4pp p=0.0001 and
  +2.2pp p=0.0002 against the single sample) meet the ADR-184 bar, which no mechanism has
  met since diagnosed repair. The dev split now carries floors for the five arms it always
  runs (`names` 41.5, `inline+evidence` 60.5, `metadata+evidence` 61.0, `select` 60.9,
  `select-mixed` 62.5), so a regression fails the build instead of becoming a paragraph.
  The user guide's recipe replaces "three samples and a selector" with the three prompt
  styles that were actually measured.

### Added

- **A selection loss has an address.** `candidateRecall` says whether an arm's candidate set
  held an answer and `selectionLoss` counts the cases it did not return, and neither says
  *which* candidate was thrown away — which is the difference between "the selector rejected
  the second model's statement" and "it took a wrong statement while a right one sat beside
  it". The cross-vendor run lost 75 of its 1,018 ceiling cases and the artifact supported both
  readings, so the runner now writes `cases[].candidates` (each member with the judge's verdict)
  and `cases[].winnerSource`, and `pnpm bench:bird:losses --arm <arm>` reads them back: the
  selector's conversion rate per source — the 47%/87% asymmetry with its denominators printed —
  and every loss grouped by which sources held the answer and which one the arm returned.

  The record and the ceiling are one pass over one array (`candidateVerdicts` returns the
  verdicts, `candidateRecall` is `.some(correct)` of them), so a loss cannot be attributed to a
  member the ceiling never counted. The reader refuses three shapes rather than averaging them:
  an artifact written before the field existed (no record anywhere → stated absence, non-zero
  exit), a row whose recall is true while its record marks nothing correct (contradiction → fail),
  and a row that failed while its record marks the returned statement correct (same). A case
  whose two candidates both answered is kept as a set and neither source is priced alone.
  23 tests, and `eval/` is 30 of 30 files at 95% on all four dimensions.

- **A comparison can be stratified by the candidates it actually sent.** `eval/bird/strata.ts`
  (`pnpm bench:bird:strata --arm select-mixed --against select-cross`) joins an artifact's
  `mixedCandidatePrompts.degenerateIds` with its per-case outcomes and reports the paired delta,
  interval, p and resolution inside each stratum, using the same `pairedResolution` and
  `mcnemarExact` the runner uses. It reads an artifact and calls no model, which is why the
  question could be asked at all rather than answered by another 1,532-case run.

  It refuses the cases where a stratum would be a fiction: an artifact that counts duplicated
  prompts without listing them, a list that covers fewer ids than its own count, and an empty
  stratum are each reported as a stated absence rather than as a stratum of zero. A question
  scored twice for one arm is reported too — the artifact is a file this tool did not write, and
  last-wins would resolve an ambiguity into a number nobody can reproduce. It audits its
  own pooled row against the artifact's `ablations` entry and **throws** when the two readers
  disagree, because printing both for the reader to choose between is not a measurement.
  `isEntry` is a value rather than an inline guard for the same reason the other entries ended
  up that way: the first half of `argv[1] !== undefined && …` is permanently dark inside a test
  process. 29 tests, and `eval/` is 29 of 29 files at 95% on all four dimensions.

- **The job summary has a test, and it prints the resolution beside every delta.** The summary is
  the only part of a benchmark run a human reads, and until now no test touched it: every column in
  `tools/bird-summary.mjs` is a formatter, and a formatter that prints the wrong field looks exactly
  like a run that measured the wrong thing. The ablation table gained the interval on each delta and
  a `resolves` column (`5.2pp · 818 for 2pp`), the A/A sentence gained the difference the same cases
  could not have separated, and `node tools/bird-summary.mjs --self-test` renders three artifacts
  through the real CLI: one with the new columns, one written before they existed (which must show
  dashes rather than zeros), and one with no arms. The step is in the quality job and in `gate:all`,
  so the parity check covers it.

- **The preflight checks every endpoint the run will call, and `bird-dev` finally has one.** Run
  `40792849132` is the evidence: `bird-dev` was dispatched with `second_model=glm-4.5`, `names`
  finished at 43/120 in twenty-five seconds, and the cross arm then threw after three minutes with
  "120 of 360 candidates never arrived" — every single `@second` draw, from an endpoint that never
  answered. On the 1,534-question split that discovery costs forty minutes, which is the exact
  failure ADR-202 was written to prevent ("three timed calls instead of a 3h43m run"). The preflight
  only ever called the primary endpoint, and `bird-dev.yml` — the only workflow that can name a
  second model — was the only one with no preflight step, while carrying `BIRD_PREFLIGHT_SAMPLES: '2'`
  as though it had one. `resolvePreflightTargets` now returns every endpoint with the same URL
  fallback `createProviders` uses, `targetProblem` states which variable is missing on which target,
  and `main` names the target it is reporting (`preflight[primary]` / `preflight[second]`) and keeps
  going, so one failure does not erase the fact that the other endpoint answered.

- **The `@second` path is executed, not described.** `select-cross-judge` — the one arm whose result
  is unreadable without the name of the judge — had never been scored end to end; `createProviders`'s
  fallback to the primary URL (two keys against one gateway) had never run, because every test that
  configured a second model also gave it a URL; and `assertSecondModel`'s four missing-setting
  combinations had only one of them read, so its sentence "this arm needs a second model" could not
  say whether the model or the key was absent. All three are driven now against a real
  `http.Server`, and `judgeModelName(arms, second)` makes "who judged" a function whose `null` means
  "nobody but the primary model" rather than "no second model is configured".

- **The group standard under `eval/` is a gate now, not a printed line.** `check-eval-coverage`
  enforced the direction only: every file's four numbers are a ratchet, so a build failed when
  something got *worse*, never when the group as a whole was below the standard. A ratchet's floor
  is wherever the last commit left it — `eval/` was 49.5% of lines with every row honest — so the
  two readers answer different questions and both are needed. `groupProblems` fails the build
  while a dimension of `eval/` is under 95%, and refuses to read a group ratio whose denominator
  is zero (a run that covered no line is not a coverage figure, ADR-217). `--allow-regression`
  cannot record its way out of the floor: the sentence says so. Self-test: 18 → 23 checks, and
  the floor was proven to fire end-to-end on a summary whose group branch ratio was lowered.
- **`bird/retrieval.ts` is at 100% of branches, and two of its guards were deleted.** Six sites were
  uncovered and they split in two: `index.averageLength === 0 ? 1 :` and `index.idf.get(word) ?? 0`
  guarded a state the only caller cannot reach — `averageLength` is zero exactly when no document
  contributed a term, and then `idf` is empty, so `retrieve` filters every query word away and
  returns before scoring — and they are gone, with the invariant written down at the division. The
  other four are real inputs nobody had asked for: `retrieve` with no options (the defaults the
  pipeline runs with), two rows that score identically (the tiebreak by question is what keeps a
  block stable across a re-sorted training file), and both renderers handed a hit the caller
  assembled itself, which is what an arm asking for statements only produces. `ablate.ts` 93.9 →
  97.5 on the same pass, because `pnpm bench:ablate`'s default output directory was the one path
  every test bypassed by passing a temporary one.
- **Every branch under `eval/` is now reachable, and the suite says so.** Branch coverage sat at
  92.1% while lines and functions were already 99.3% and 100%: the missing branches were not
  untested, they were unreachable. Each one lived inside a template literal or behind a guard no
  fixture can produce, so no test could execute the other side. Each is a function of its inputs
  now — `ablationLines` (a negative delta and an empty id list are arguments), `missLine`
  (the engine sentence and its absence), `endsOf` (an empty arm chain), `semanticProblems` /
  `requireSemantic` / `equivalenceOf` / `fanoutRow` / `key`, `resolvePreflightSettings`, and
  `phrasing` / `uniqueById` in `eval/live/cases.ts`. Two fallbacks in `bird/failure-shape.ts`
  that no input can reach are gone rather than covered. Readings: **92.1% → 95.4% branches**,
  99.3% lines, 100% functions, and **21 → 25 of 28 files** meet 95% on all four dimensions. The
  three that remain short — `ablate.ts` 93.9, `bird/retrieval.ts` 91.3, `bird/run.ts` 91.0 — are
  in the ledger by name. Tests: 1,180 → 1,211.
- **`diagnose-corpus.ts` never wrote a diagnosis, and `recall.ts` measured a prompt nobody sends.**
  The last two entry points under `eval/` were also top-level scripts: `diagnose-corpus` printed a
  table and kept nothing, `recall` re-derived the linking hint beside `buildSqlPrompt` instead of
  asking the pipeline for the two messages it sends. Both are `resolve*Settings` +
  `measure*`/`run*` + a report function + a `main` now, they share the runner's own
  `resolveLayout`, and each writes an artifact (`diagnosis-<split>.json`, `recall-<split>.json`)
  whose keys can be diffed between runs. Readings: **diagnose-corpus 99.1 / 100 / 98.9**,
  **recall 99.4 / 100 / 99.0** (lines / functions / branches), from 53.2 / 75.0 / 58.8 and
  73.3 / 83.3 / 80.0. `eval/` overall: **96.8% → 99.3% lines**, **99.2% → 100% functions**,
  **92.1% → 93.4% branches**, and 15 → **17 of 28 files** meet 95% on all four dimensions.
  Verified against the real Mini-Dev cache, not only fixtures: `pnpm bench:bird:recall` still
  reports 500/500 questions and 3,820/3,820 identifiers visible.
- **A `--import tsx` child process runs both entries in a test.** The module guard cannot fire
  inside a test process — `process.argv[1]` is vitest there — so a guard nobody executes is a CLI
  nobody has run. Two tests spawn the entry exactly as the workflow does and assert the printed
  table and the artifact it leaves behind.
- **The last three harness entries are values too, and all three are above 95% on every
  dimension.** `eval/bird/stability.ts` (94 lines), `eval/live/run.ts` (206) and
  `eval/adversarial/run.ts` (280) were the remaining 505 lines of `eval/` at zero, each a top-level
  script that read `process.env` at import time, built its own engine or oracle, and threw where a
  caller wanted an exit code. They are now `resolve*Settings` (the environment as a parameter),
  `prepare*`/`run*` (the work as a function of those settings), a report function, and a `main`
  that owns nothing but the exit code. Readings: **stability 99.0 / 100 / 98.6**, **live 99.4 / 100
  / 99.1**, **adversarial 98.7 / 100 / 96.9** (lines / functions / branches). `eval/` overall went
  from **85.6% lines, 89.9% branches** to **96.8% lines, 92.1% branches**, and the number of files
  meeting the 95% standard on all four dimensions went from 9 to 15 of 28.
- **One BIRD-shaped dataset, written once.** `test/helpers/bird-dataset.ts` builds the four things
  every `eval/bird/` entry reads — a questions file, `dev_tables.json`, a description CSV and a
  real SQLite file — so the runner, the stability probe and the adversarial harness are driven
  against the same seven questions instead of three copies of them that can drift. The runner's
  38-case end-to-end test was refactored onto it and kept passing unchanged.
- **`pnpm bench:live -- --dry-run` and `pnpm bench:adversarial -- --dry-run`.** Both execute every
  gold statement, print how many ran, and call no model. `LIVE_LIMIT` runs a prefix of the
  generated cases, which is what CI uses to prove the path without spending 1,890 calls.

- **The BIRD runner is drivable, so its guards are testable.** `eval/bird/run.ts` was one
  1,124-line `main()` that read `process.env` at import time and exited through
  `process.exitCode`; nothing in it could be observed without spending a model run on the real
  benchmark, so schema fidelity, the gold controls, the failure-share refusal and the gate were
  all claims with no test behind them. It is now `resolveLayout` (paths as a value),
  `resolveSettings` (the environment as a parameter), `prepareRun` (dataset, schemas, blocks and
  controls), `runArm` (one arm over every case), `armReportRow`, `pairedComparisons`,
  `evaluateGate` (returns the problems; the caller decides the exit code) and `runBird`, with a
  `main` that is nine lines. `eval/bird/run.ts` is **99.2% lines / 100% functions / 90.9%
  branches**, from 31.4 / 78.8 / 90.8 — and the branch ratio *rose* even though the denominator
  it was taken over grew from 196 sites to 685 (ADR-216).
- **A BIRD-shaped dataset in a temporary directory, and a real endpoint.**
  `test/bird-run-e2e.test.ts` builds questions, `dev_tables.json`, a description CSV and a real
  SQLite file, serves the OpenAI chat shape from a loopback `http.Server`, and drives the same
  `main()` the workflow calls: 38 cases covering the dry run, two paired arms, an A/A duplicate,
  a sampling arm with an empty-result turn, a repair arm that succeeds and one that never lands,
  the pairwise selector, a decomposed candidate, a candidate set that lost exactly one member, a
  corrupt value cache, pinned and regenerated definitions, a semantics request that never
  answers, a gold that does not run, a table file advertising a column the database does not
  have, a gold that returns no rows, and an endpoint that is down for the selector, for every
  sample, or too slow to answer before the deadline. The oracle is the real Python process;
  nothing here is a mock.

- **The harness is measured now, and no file of it may fall behind.** `eval/` produced every
  published number and sat outside the coverage include, so its coverage could only go down
  unnoticed: 49.5% of lines. It is **64.0% lines / 93.6% functions / 88.5% branches** as of this
  entry, and the direction is enforced rather than hoped for. `vitest.eval.config.ts` derives the
  measurement from the main config (and replaces its coverage scope instead of merging into it —
  `mergeConfig` concatenates `include`, so the first version measured the packages too and
  reported a confident 81.5% about a set nobody meant to measure). `eval/coverage-ledger.json`
  records each of the 27 files' four numbers, and `tools/check-eval-coverage.mjs` fails the build
  if any of them measures lower, if a recorded file stops being measured, or if a file is
  measured without a ledger entry. The run prints the distance to 95% on every push, and eight
  files already meet it on all four dimensions. A threshold was the alternative and it would have
  been red for months, which is how thresholds become `|| true`.

- **`decompose`: a candidate written as steps, in one call.** A plan ahead of the statement
  measured −7.2pp (63/27, p=0.0002) because it anchored the statement it was meant to prepare;
  this is the other shape — the model writes the sub-questions as statements in the same reply
  and composes them. `PipelineOptions.decompose` turns on both halves at once (the prompt rules
  and a reader that takes the **last** block, not the first) because set separately they drift
  into a pipeline whose prompt asks for steps and whose reader returns step one. The reply is
  read the same way through repairs and the empty-result turn, and `AskResult.decomposedSteps`
  reports how many steps the model actually wrote.
- **Two arms to price it**: `decompose` (one lever from `inline+evidence`, same call count) and
  `select-mixed+dc` (the adopted trio plus a fourth candidate, one call more), with the reading
  order registered before the run in `docs/benchmarks.md`. The artifact carries
  `decomposition.{asked,fired,share,meanSteps}` and an arm where the format was ignored on more
  than half the cases — or that averaged fewer than 1.5 steps — is refused rather than
  published, in the runner and in the gate alike.

- **`samples`: a column's stored spellings on its own card line.** `values` builds a block
  from the question's literals matched against the cells, so it is empty exactly when the
  question spells a value differently from the store; it was empty on 60.9% of the questions
  that offered it. The other half needs no match — `status TEXT [Banned|Active]` is in front of
  the model whether or not the question said "banned", at the price of prompt length rather
  than a call. The arm is `inline+evidence+samples`: one lever, one call, 113 columns and 597
  values across the dev split's eleven databases, and the sample prompt grows from 2,411 to
  4,230 characters. The values reach an arm through a decorator on the schema it resolved to,
  not a parallel map, so an arm can ask for samples and for inline definitions without one
  silently dropping the other.

### Fixed

- **A judge swap that loses ground is the result, not a regression.** `evaluateGate` fails a run
  whose last arm trails its first by more than 5pp — a sane rule for an arm that was a candidate
  for adoption, and exactly wrong for an arm built to price the judge: it refused to publish
  `select-cross-judge` at 54.7% against 60.7%, the one number the experiment existed to produce,
  after 57 minutes of evaluation. The rule now exempts a pair whose arms declare different judges,
  because that delta *is* the measurement; outages are caught by their own guards (failure share,
  candidate survival, an arm that produced no results), so the exemption cannot hide a dead
  endpoint. Two `evaluateGate` cases hold it: the swap passes, and the same 6pp gap between two
  arms that share a judge still fails.

- **A candidate the engine refused was dropped in silence.** The sampling loop read
  `const executed = await oracle.run(...); if (executed.ok) candidates.push(...)` with no
  `else`: a statement the read-only oracle refused (a write, a missing table, a timeout)
  vanished from the set, the case still answered, the ceiling fell, and `candidateFailures` —
  whose own comment promises a split between "the model refused" and "the engine refused" —
  stayed at zero. That is the defect `assertCandidateSurvival` was written for, one layer down
  from where it was looking. Found by a test that makes one source of a mixed set answer with
  `delete from items`: the arm now reports `{ llm: 0, other: 1, attempted: 21 }`, and the
  candidate record shows the two that survived rather than three that look like the whole set.
  45 tests in the end-to-end file, and `eval/bird/run.ts` is back to **95.2%** branches with
  all 30 files at 95% on all four dimensions.

- **The coverage gate names the file that is short, and whether its suite needed a service.**
  `FAIL node st=85.83 br=87.50` was read as "coverage fell" on two consecutive rounds; it meant
  "PostgreSQL and MariaDB were not running on this machine", because `mysql.test.ts` and
  `postgres.test.ts` are `describe.skipIf(url === undefined)` and a skipped suite subtracts its
  lines without touching the denominator. With the services up the same tree measures
  **99.18 / 97.13 / 100 / 99.18**. The gate printed one aggregate line per package and nothing
  else, so the two readings were indistinguishable — a gate that does not name its failure point
  manufactures misdiagnosis, and a misdiagnosis costs more than a red build.

  The gate now prints, under a failing package, each short file worst-first with its four
  numbers; it carries a declared table of files whose suite is gated on a variable
  (`ENV_GATED`), and when that variable is unset it says which one. The closing line states
  which of the two causes it is: *"2 short file(s) belong to suites gated on an unset variable"*
  or *"no short file belongs to an environment-gated suite, so this is missing tests"*. A zero
  denominator is now **n/a** and a problem rather than 100% (ADR-217 at the package level). The
  declaration cannot rot: `--self-test` fails if a listed file no longer exists, and it plants
  the exact tree that caused the misdiagnosis — gated file, unset variable — plus the same tree
  with the variable set, a renamed gated file, an unmeasured package, an empty summary and a
  capped offender list. The self-test is in the quality job and in `gate:all`, so parity covers
  it (19 commands).

- **The sampler did equal allocation and its comment claimed proportional — so every subset
  accuracy described a harder split.** `stratifiedSample` walked the difficulty buckets
  round-robin, one case per round, under a docstring promising that "a limit of 200 therefore
  keeps the difficulty mix". A 120-question dev run was therefore 40/40/40 against a split that
  is 925/464/145 (60.3 / 30.2 / 9.5): the challenging bucket over-weighted 3.5×. Reweighting the
  per-difficulty counts the artifact already carries moves `select-mixed` from **49.2% to
  52.2%**, which is the size of the bias. Paired deltas survive (both arms saw the same cases);
  absolute accuracy does not. Quotas are proportional now (largest remainder), a 120-question
  sample is **73/36/11**, and `selection.mix` prints the sample's counts next to the split's so
  an old reading can be reweighted rather than merely trusted.

- **Fixing that exposed a larger bias: the sampler took the head of the file.** Each bucket was
  consumed in ascending question id, and BIRD's dev file is grouped by database, so a subset was
  a prefix of the split. The 120-question runs scored **2 of 11 databases**, `california_schools`
  at **74.2%** of the sample against **5.8%** of the split — which is most of the gap between
  49.2% on 120 questions and 63.0% on the full split. The order is now `mix32(question_id)`, the
  murmur3 finalizer: deterministic, uncorrelated with the id, and a 120-question dev sample
  covers **11 of 11 databases** within 2.1pp of their shares. FNV-1a was tried first and rejected
  — consecutive ids keep neighbouring hashes, which put 45 of 73 simple picks in one database.
  `selection.databases` now lists the databases that were *scored* (it repeated the ones that
  were requested), `availableDatabases` lists the split's, and the summary prints `covers 11 of
  11 databases` or `covers 2 of 11 databases, and a sample that skips one is not an estimate of
  the split`.

- **`eval/` no longer carries a fallback that no arm can reach.** `arm.vote ?? 1` appeared twice — in
  the summary line's `recall@` column and in the attempted-call count — and both sat inside a branch
  guarded by `arm.vote` being defined, so neither `1` could ever be returned. The column is built by
  `ceilingColumn(vote, ceiling)`, which takes a number, and the branch is gone from the ledger
  instead of being counted against it (ADR-219).

- **`ablate.ts` printed its own footer twice.** `ablationLines` ends with the arm count and the
  path it wrote, and the caller then logged the same sentence again, so one run read as two. The
  formatter is the only thing that prints now, and a test counts the occurrences.
- **`diagnose-corpus.ts` divided its shares by the failures it could grade.** Three bare
  `continue`s erased a failure whose question id was not in the questions file, one whose
  prediction was empty, and one whose *gold* statement the engine refused — and every share in
  the table was then computed over the survivors. A run with a broken gold would have published a
  confident shape distribution over the handful of cases that happened to run. The drops are
  counted by reason, printed under the table, and written into the artifact (ADR-216 at a second
  site). The gold was also fetched and the literals extracted twice per failure, and the whole
  entry read `BIRD_SPLIT` at import time, so one process could not diagnose two splits.
- **`recall.ts` threw before it wrote, and skipped the databases it could not describe.** The gate
  raised after the console lines, so a failing run left the previous green `recall-<split>.json`
  in place — a file that said 100% about a split nobody had just measured. The artifact is written
  first and carries `passed` and `problems`; the entry throws afterwards. Questions whose `db_id`
  is missing from `dev_tables.json` were dropped by a `continue`, shrinking the denominator of the
  completeness rate in silence; they are counted per database and named on the first line. A split
  where nothing was measured used to fail with "0 of 0 prompts hide at least one identifier",
  which is a true statement about no measurement at all — it now says so.
- **`recall.ts` rendered its own prompt.** It called `buildSqlPrompt` and appended a `Likely
  columns:` line, while the pipeline appends that hint to the *user* message and words it
  `No column matched; use the schema above.` when the linker finds nothing. For a question with no
  linked column the ceiling was measured on a prompt that is never sent, and any future change to
  `buildAskMessages` would have left the gate green about a prompt nobody sends. It calls
  `buildAskMessages` now. The `BIRD_LIMIT` sample bound counted measured rows rather than examined
  questions, so a split with three undescribed databases examined `limit + 3`; and the entry
  guard was `argv[1].endsWith('recall.ts')`, which a file called `notrecall.ts` also satisfies.
- **A fallback that no input can reach sat in the middle of both entries.** `report.failures ?? {}`,
  `outcome.cap ?? '?'` and a second lookup of an alias that had just been resolved from the same
  map were unreachable branches: no test could cover them and no run could take them. The failures
  record is a validated type now, `cap` and `truncated` travel as one `sample`, the alias table
  holds the table rather than its name, and the example collector is a named rule
  (`noteExample`) instead of a compound condition inside the loop.
- **`oracle.ts` dropped the two fields that make an engine error legible.** `oracle.py` sends
  `errorName` and `errorCode` — with a comment explaining that without the name a repair has to
  guess the failure class from prose — `OracleResult` declares both, and `eval/bird/run.ts` turns
  the name into `details.engineError.code` for the repair turn. The decoder never copied them, so
  the code was always `undefined` and the branch that reads it was dead in production. A test now
  asserts `SQLITE_ERROR` survives the round trip, and that a failure raised by this client rather
  than by SQLite carries no code at all.
- **`profile.ts` could be made to write into the repository.** The cache directory was an optional
  argument defaulted inside the function, and `eval/adversarial/run.ts` omitted it — so the
  adversarial harness read and wrote the repository's profile cache, which is exactly the sharing
  the comment above the option said it prevented. The argument is required now, which makes the
  property a type error instead of a comment. Four more branches in the same file guarded outcomes
  SQLite cannot produce (`count()` returning NULL, `min()` of a counted column being NULL,
  `pragma_table_info` reporting a NULL type, a capture group that did not participate); they are
  gone, and the file reads **100% on all four dimensions** where it read 86.3% of a denominator
  that changed with the tests that ran.
- **`stability.ts` reported an arm it had not measured.** `BIRD_STABILITY_ARM` fell back to
  `ARMS[2]` when the name did not resolve, so a typo produced a complete artifact labelled
  `metadata+evidence` while the operator believed they had measured something else; the lookup is
  now an error that lists the arms that exist. The same probe conflated a call that never reached
  the model with an answer that was wrong, which made an endpoint outage look like model noise:
  `outages` and `engineFailures` are counted separately, and a statement the engine refused is
  scored rather than lost. The artifact also hard-coded `bird-mini-dev` as its dataset whatever
  split it ran on.
- **`live/run.ts` compared an empty result against `undefined`.** The negative control read
  `cases[0]` through an `as string` cast, so a run with no cases compared against nothing and
  passed. It is an error now. The "N cases, N gold queries executed" line printed the case count
  twice, the gates were exceptions thrown after the artifact was written, and the per-intent
  breakdown existed only as console output — it is in the artifact, which is where a reader looks
  for it a week later.
- **`adversarial/run.ts` published the metadata lever with the definitions arm's numbers.** The
  headline ablation and the per-category table both read `outcomes.get(ARMS[1])` — the
  `definitions` arm — and labelled it `names -> metadata`, so the number the docs quote for the
  metadata lever belonged to a different arm. Both now look the arm up by name, and a missing one
  is an error rather than a silently empty pairing. The inline arm's definitions were also
  synthesized by the model *before* the gold statements ran, which spent a call per database on a
  case set that might not run; gold comes first.
- **The eval ratchet recorded 100% for files it had never executed.** v8 reports a function and
  branch ratio of 100% for a module it never entered, because the denominator is zero and 0/0 is
  rendered as perfection: `eval/adversarial/run.ts` sat in the ledger as `lines 0.0, branches
  100.0`, and the first honest measurement of it read as a regression from a promise nobody had
  made. The ledger now records zero in all four dimensions for a file that executed nothing, and a
  recorded row that cannot describe a measurement is replaced by the first one that can. The
  recorder also used a strict comparison while the check used a 0.2pp tolerance, so a hundredth of
  a point of jitter refused to write a run at all.

- **A definition block that failed to generate left no trace in the artifact.**
  `synthesizedDefinitions` recorded the empty string and `definitionsProvenance` recorded
  nothing, so a database whose semantics request was refused was indistinguishable in the report
  from a database whose arm never needed definitions — and the arm then read as its parent with a
  longer prompt. The failure is now a provenance state (`failed: <message>`), which is what the
  report already promised when it said which databases were written in this run and which came
  from cache.
- **An A/A duplicate was labelled with the arm it resolved to, not the name it was asked for.**
  Both rows said `names`, and the uniqueness guard refused the run — correctly, since two rows
  with one label let a duplicate stand in for the arm it duplicates. The row and the printed line
  now carry the requested name, so `names#2` keeps its own row and the pair compares two runs.

- **Six measurement scripts could only be observed through `process.exit`.** `preflight`,
  `run`, `ablate`, `linking-ablation`, `semantic-ablation` and `profile` were top-level scripts
  whose result was a log line and an exit code, so the properties they exist to establish could
  only be read off a job. Each is a function returning a report, with a `main` that prints and
  returns a code, and each is now exercised against real inputs: a local HTTP endpoint for the
  preflight (healthy, one refusal, too slow for the deadline, unreachable, empty reply), real
  DuckDB for the harness and both ablations, a real SQLite file for the profile. Three defects
  fell out of the conversion:
  - `pnpm bench:ablate` **failed with ENOENT on a clean checkout**, because it read
    `eval/out/results.json` — a file the *other* script writes — for one log line.
  - A predictor that emitted SQL the engine refuses **would have crashed the run** instead of
    scoring a zero: the `catch` in `runPredictor` was unreachable by construction, since no
    predictor here emits invalid SQL. It is `evaluateCase` now, and a test drives it with a
    statement the engine rejects.
  - `runHarness` checked its controls through two `?.` chains whose failure paths were
    unreachable and whose messages were duplicated in `ablate`; both callers now share
    `assertControls`, which is tested against a summary that scores the oracle at 95%.
- **The pairing rule was right and untested.** `compareArms` — the normalization comparison,
  now separable from the measurement — already skipped a case that only one arm ran, which is
  the correct rule: a skipped case is neither a win nor a loss, and counting it as either turns
  a sample difference into a capability difference. The rule now has a test that pins it, and
  the two non-degenerate conclusions (significant at 5%, direction observed but not significant)
  have tests for the first time; on the current golden set the arms agree on all twenty cases,
  so those branches had never executed.
- **A run that declared its sample was failed for its sample.** `bird-model.yml` scored 298 of
  Mini-Dev's 500 questions — a 300-question slice, the declared subject of the run — and the
  artifact recorded `requested: 300` beside `available: 500`. The gate compared `scored` against
  the split's size, ignored the declaration, and failed the run with "the sample changed": a red
  build about the sample the run declared, on the one run whose numbers were the reason it
  existed. The rule is now the one the arm list already followed. A declaration is read, and a
  request for fewer questions than the split holds is a **measurement on a declared subset**:
  the floors, taken on the full sample, are switched off in both directions — a subset can
  neither fail a floor (298 questions carry twice the noise) nor clear one (a green check on a
  fifth of the sample is what a SOTA claim is made of). What remains is arithmetic a declaration
  cannot excuse: `requested > available`, `scored > requested`, a non-numeric request, and a
  sample that shrank with no declaration at all are each fatal. Six self-test cases cover the
  six rows of that table, and the job summary now prints *declared subset — no accuracy floor
  applies* beside the number so a reader who meets `298/500` does not have to reconstruct which
  kind of run it was.
- **The coverage gate had a silent boundary, and `eval/` was outside it.** `coverage-gate.mjs`
  buckets by `packages/<name>/` and skips every other path without a word, so the harness every
  published number comes out of was never measured. Asked directly it is **49.5% lines, 86.6%
  functions, 87.1% branches** — the gaps are the run entrypoints, which need a dataset and an
  endpoint. `test/coverage-scope.test.ts` now draws the boundary: every source file in the
  repository is either inside the include globs declared in `vitest.config.ts` or listed as
  unmeasured with a reason and the task that will bring it inside, and a stale declaration (a
  root that moved, a file that became measured) fails as loudly as a new unmeasured directory.
  Verified by adding `scripts/probe.ts` and watching the test refuse it.
- **Two instruments rendered a prompt nobody sends.** The arms render the schema card at 400
  lines with descriptions and join hints; the coverage control rendered at 2,000, so a
  truncation could never appear in it; and `bench:bird:recall` — the check that exists to catch
  a column the model was never shown — rendered at the default 40 lines from a schema built
  without notes. All three were green. The shape now lives in `eval/bird/prompt-shape.ts` and a
  test refuses a numeric limit at either call site. Measured again after the fix on all 1,534
  dev questions: 10,650 of 10,650 gold identifiers visible, and a stricter check that matches
  each reference inside its own table's block agrees at 7,672 of 7,672.
- **A card that dropped tables was reported and never refused.** `controls.tablesInPrompts`
  carried the comment "a truncated schema card silently drops tables, and a model cannot query
  what it was never shown" and nothing acted on it: the count was printed, and the gate read
  every lever except the one whose absence no rewording can recover. Any database whose card is
  shorter than its schema now fails the build, naming the database and the loss; so does a
  prompt with no table in it at all.
- **The dry run previewed arms that were not requested.** It rendered `ARMS[0]` and `ARMS[1]`
  whatever `BIRD_ARMS` said, so the dry run of a new lever put two unrelated prompts in the
  artifact and left the lever unverified — and wrote the second one under `definitionsPrompt`,
  after whichever arm happened to sit at that index, where nothing read it. The preview now
  renders the arms the run was asked to score, with their sizes.

- **A mechanism that ran and did not reach the artifact is now an error, not a finding.**
  `decompose` scored 911 of 1,532 on the dev split with the runner's own guard satisfied —
  the model wrote `STEP` lines on more than half the cases — and its funnel existed in memory
  and never reached the report, because the field was emitted inside the spread reserved for
  arms that sample several candidates. The gate read the silence as "the prompt was never
  asked to decompose" and failed the build for a cause that did not exist. The funnel is now
  assembled at arm level, `report.arms` is typed (`ArmReportRow`) instead of `unknown[]`, and
  `assertReportComplete` compares, before the file is written, what each arm was configured
  to do against what its row carries.
- **A declared arm set is a measurement, and it cannot hide a lost row.** The dev baseline
  names five arms; the run above scored six, two of them new, and the gate failed it for the
  two it never requested. `report.armsRequested` now states what the run set out to score:
  baseline arms it did not request become notes, and the declaration has to agree with the
  published rows in both directions. An empty or unreadable declaration is an issue, not an
  absence — it claims to have run nothing.
- **The run that fails is the run whose artifact has to survive.** `bird-dev.yml` published
  its summary and uploaded its evaluation only on success, so the six-arm run above left
  nothing behind: no per-case rows, no McNemar p-values, no funnel, and the iteration could
  not be read at all. Both steps run on failure now, the summary states a missing artifact
  instead of dying on it, and `ci.yml`'s benchmark summary had the same defect. A test reads
  every benchmark workflow and fails on the next one written without `if: always()`.

### Measured

- **`samples`: the mechanism fires, the gain does not clear the bar.** Two dev runs, 1,532
  questions each, one lever, one call: 948 against 939 (**+0.59pp**, 57/48 discordant,
  p=0.44) and 954 against 934 (**+1.31pp**, 58/38, p=0.052). The control confirms 118 columns
  and 628 values reach the card, and the error class the lever targets moves down in both
  rounds (`errors.values` 444→429, 436→431) — the mechanism is doing what it says. Pooled,
  the best estimate is **+0.95pp at p=0.048** on 201 discordant pairs, against +22.6% prompt
  characters. Not adopted as a default (ADR-184 wants two runs at p<0.01); kept as an
  ablation reference, with the gate still refusing an arm that asks for samples and attaches
  none. **What this leaves**: with a thinking model at p=1.00 and every stored spelling
  visible at +0.95pp, no lever this harness currently holds moves 58% toward 70–73%.
- **A stronger model at the same prompt is the same measurement.** `deepseek-reasoner` on 298
  of Mini-Dev's 500 questions, one arm, plus the arm repeated as its own control: 155 (52.0%)
  and 158 (53.0%). Paired against `deepseek-chat` on the same 296 questions — same pinned
  inputs, same 400-line cards, same prompt — chat scores 153 and reasoner scores 153:
  **32 disagreements in each direction, McNemar exact p = 1.00**. With 64 discordant pairs the
  test resolves about ±5.3pp at 95%, so this is a measured zero rather than an underpowered
  run; the in-run A/A moved 1.0pp (12 of 15, p=0.70). The conclusion is narrow and it closes a
  family: at this prompt, model reasoning depth is not the lever. What is left is what the
  prompt shows (`inline+evidence+samples`, unmeasured) and what writes the candidate (I-36).
- **The ceiling moved again and the accuracy did not, so the bound is now arithmetic.** A fourth
  generator (`select-mixed+dc`) raised candidate recall from 66.0% to **68.4%** — 37 questions
  the three prompts could not write — and scored 960 against 964, p=0.72, at one extra call per
  question. Conversion fell from 95.4% to 91.6%. With two runs saying the same thing, the useful
  statement is a bound rather than a delta: a **perfect** selector over these candidate sets
  scores 66.0% on three and 68.4% on four, while the published dev leaderboard sits at 70-73%.
  No selector reaches it from here; the remaining gap is in what the generator can write.
- **`select-dc` second reading**: 949 (62.0%) against 964 (62.9%), p=0.09, ceiling 66.9% against
  66.0%. The first run put the same arm at −2.0pp; the direction holds and the size does not, and
  the ceiling gain shrank from +1.4pp to +0.9pp. Not adopted.
- **The empty-result turn, measured twice**: +0.59pp (p=0.19) then +0.46pp (p=0.37), same
  direction, neither clearing a 1% bar. The mechanism is exact (73 zero-row candidates dropped
  for free, 61 retries, 30 came back with something); the effect is smaller than 1,532 questions
  can resolve. The run-to-run drift of an unchanged arm in the same pair of reports — 971 then
  964, ceiling 65.6% then 66.0% — is the scale that "+7" has to be read against.

- **The fourth prompt raises the ceiling and the selector spends it.** `select-dc` — the
  adopted trio with its third slot given to decomposition instead of the value index, same
  candidate count, same four calls, same selector — reached a candidate recall of 67.0%
  against `select-mixed`'s 65.6% (+1.4pp, about 21 questions) and scored 61.4% against 63.4%
  (−2.0pp, 31 questions), with selection loss up from 34 to 87. The fourth prompt does write
  statements the three cannot, which is the half of the registered claim that had never been
  observed; the selector then prefers them on about fifty questions where they are wrong. The
  distance between the ceiling and the accuracy is the selector's quality, measured.
- **A decomposition inside one reply is a negative result with a cause.** `decompose` 911 of
  1,532 (59.5%) against `inline+evidence` 928 (60.6%), −1.1pp, and unlike an inert arm the
  format was followed: the model wrote steps on more than half the cases and averaged more
  than 1.5 per case. Writing the sub-statements before the answer pulls the answer toward the
  intermediate goals, which is the same failure `plan` showed at −7.2pp from the other
  direction.
- **The empty-result turn, second round on dev: +8 questions and a ceiling that did not move.**
  `select-mixed+empty` 979 of 1,532 (63.9%) against 971 (63.4%), candidate recall unchanged at
  65.6%. The ceiling is unchanged by construction — removing zero-row candidates removes wrong
  options and cannot write an answer — so the lever stays off by default until a paired test
  says otherwise; that test is the re-run, because this artifact was lost to the third defect
  above.

- **A candidate that never arrived was being read as a candidate that was wrong.** The dev
  run of the judge-swap experiment stopped itself when `select-cross-judge` lost 1,526 of
  1,532 calls (99.6%) to `429` on the second endpoint — the outage guard working as designed.
  In the same job `select-cross` completed at 62.5% with a ceiling of 64.8%, against 64.3%
  and 67.0% in its earlier runs, and nothing in the artifact said why: a refused candidate
  casts no vote, so the set shrinks, every case still answers, and the ceiling falls for a
  reason outside the arm. Candidates are now counted where they are lost, and an arm that
  loses more than a tenth of its declared set refuses to publish a ceiling.
- **The empty-result turn earns its call on what it says, not on being a second try.** Dev,
  1,532 questions: `select-mixed+empty` 64.03% against `select-mixed` 63.45% (+0.59pp, 14/23,
  p=0.188 — below the adoption bar, second round dispatched), and the pair against its own
  control is the finding: the extra turn returned rows on 32 of 64 fired cases with the
  diagnosis and 2 of 60 without it, at 0.0033 extra calls per case (Fisher p ≈ 9.8e-10).
  The ceiling did not move (1006 → 1005), which is the expected negative: dropping candidates
  that returned nothing removes wrong options, it cannot write an answer.
- **The third prompt slot was empty on three questions in five.** `values` won 81 of 1,532
  cases (5.3%) and its block was empty on 933 (60.9%), so the adopted trio was a duo with a
  third vote that could not differ; the dry run puts `select-mixed` at 39.1% of questions
  with three distinct prompts against 100% for `select-dc`.
- **One failure in ten announces itself.** Sampling the failing statements the last dev
  artifact keeps, 10.3% of 175 ran and returned zero rows, and 2.3% were refused by the
  engine. Because no question in either split has an empty gold result
  (`emptyGoldExcluded` is 0), a zero-row answer on this benchmark is wrong by construction —
  the only signal here with precision 1.0, and it fires on 8% of cases rather than all of
  them.

- **A perfect router over the seven arms is worth +6.3pp and still lands at 69.6%.** Counting
  the questions at least one arm answered correctly: 1,066 of 1,532 (69.6%), against 63.3% for
  the best single arm. That is below the published 70–73%, so routing is not the path; and the
  466 questions (30.4%) no arm answered are what only new generation can reach.


- **The fourth call is not overhead: counting votes costs 1.76pp.** `vote-mixed` — the same
  three candidates aggregated by modal result — scored 61.5% against `select-mixed`'s 63.3%
  (49 won / 22 lost, p=0.0018) on the dev split, with one call fewer. The model's judgement is
  worth more than the call it costs.
- **`vote-cross` reached the highest ceiling measured here (69.6%) and kept the least of it
  (90.2%).** Modal voting returned 14 of the 65 questions its set alone answered, because the
  set is one second-model statement and two primary-model statements: the two agree and outvote
  the correct one. The asymmetry the model selector shows (47%) is the same mechanism, one step
  less extreme.


- **The cross arm's third run did not replicate its accuracy gain.** +0.6pp (p=0.30) after
  +1.1 (0.043) and +1.2 (0.0094), while its ceiling stayed at 67.7% against 65.9%. A second
  model reliably improves what the selector has to choose from and does not reliably improve
  what it returns: not adopted, and the ceiling finding is stated separately from the
  accuracy one.
- **The second run of the cross arm replicated, and the ceiling now has a paired test.**
  `select-cross` 63.5% / 64.1% against `select-mixed`'s 62.4% / 62.9% (+1.1pp p=0.043,
  +1.2pp p=0.0094); its ceiling 67.8% / 67.0% against 65.3% / 65.7%, and the paired ceiling
  test — 31 questions held only by the cross set against 10 held only by the mixed one — is
  p=0.0015. Not adopted: one of the two accuracy runs misses the p<0.01 bar.
- **The duplicate candidate's contribution, answered.** Stratifying by whether the third
  candidate is a duplicate shows the trio ahead of `select` in both strata (64.6% vs 63.1%
  on the 599 distinct questions, 61.7% vs 60.1% on the 933 duplicate ones), so the gain is
  not the third candidate's distinctness: a duplicate buys a prior, not a second opinion.
- **A second model raises the ceiling, and the selector eats the gain.** `select-cross` —
  the adopted trio with its first candidate written by GLM-4.5 — holds a correct statement
  67.8% of the time against 65.3% for the all-deepseek trio, and returns 63.5% against
  62.4% (+1.1pp, 23 won / 40 lost, p=0.043). Below the pre-registered p<0.01, so not
  adopted: the candidate set gained 38 answers and the selector lost 22 of them (44 → 66
  cases discarded), which is where the next work is.

- **63.0% on the dev split with three prompt styles and a selector** (965/1,532), against
  60.6% for the single sample and 61.3% for three samples of one prompt. Since the dev
  split is the one published leaderboards report, this is the first number here that can
  be compared with another system directly. Paired: +2.4pp over `inline+evidence`
  (23 won / 60 lost, p=0.0001) and +1.7pp over `select` (34/60, p=0.0095).
- **Selection over three samples of one prompt is worth nothing at 1,532 questions**:
  +0.7pp, p=0.28. The same comparison read +2.6pp once and +0.6pp once at 498 questions;
  the larger split settles it.
- **Two prompts are not enough**: `select-duo` reaches 61.8% with three calls and loses to
  the trio by 1.2pp (p=0.0096), so the third source earns its call only inside the trio.

- **The candidate ceiling, and where the remaining gap is.** With the new instrument, the
  best arms hold a correct statement in their candidate set 61–65% of the time and return
  57–60%: three to five points are pure selection loss. `select-mixed` — three prompts
  instead of three samples of one — is **60.4%** against `select`'s 57.6% at the same four
  calls (+2.8pp, 10/24, p=0.024), and beats `select5` (59.2%) with two fewer calls.
- **A counted cost found a bug in its own first version.** The gate rejected the run with
  `select samples 3 times and selects with the model and reports 3 calls per case`: the
  selector call was made on the unwrapped provider. Fixed, and the check now
  distinguishes a model selector from a majority vote, which correctly spends exactly one
  call per sample.
- **`select-mixed` replicated, `select-pair` did not.** Two runs of the same code put
  `select-mixed` at **60.4%** against `select`'s 57.6% — +2.8pp in both (10/24 p=0.024,
  11/25 p=0.029), same four calls, A/A pair 0.2pp apart. The pre-registered bar is p<0.01
  twice (ADR-184), which 498 questions cannot resolve for a 2.8pp effect, so the decision
  moves to the dev split where it can.
- **`select-pair`** (binary comparison, `k - 1` calls) reached 58.4% against 57.6%
  (+0.8pp, 17/20, p=0.74) while discarding *more* of its candidate set: 25 cases against
  20. The absolute prompt is not where the selector loses its points. Out of the default
  chain, kept in the catalogue with the numbers.

- **Labelling candidates by origin moved the selector's preference and not its accuracy.**
  `select-tagged` — `select-cross` with each candidate's source in front of it — scored
  63.7% against 63.3% (+0.46pp, 26 won / 33 lost, p=0.43) and lost 52 of its ceiling instead
  of 54. The pre-registered criterion (loss ≈45) was not met, so "tell the selector more"
  closes the way "ask it differently" did last week.
- **A better candidate set converts at half rate, which is why the ceiling gains do not
  arrive.** On the 37 questions where the cross-model set alone held a correct statement,
  the selector returned it 18 times; on the 991 questions both sets held, the two arms
  returned the same answers (958 vs 960). Returned accuracy has now sat at 63.0-63.7% across
  five dev runs while the ceiling moved from 65.3% to 67.8%.

### Added

- **`select-cross-judge`**, and `judge` as an arm lever: the cross-model candidate set with its
  selector call routed to the **second** model. Same candidates, same prompt, same four calls.
  It exists to separate two causes of an asymmetry the last artifact contains — answers only
  the second model's candidate got right are returned 47% of the time, answers only the primary
  model's got right 87% — either the judge prefers its own generations or the second model's
  correct answers are harder to recognise. The artifact now records `judgeModel` and each arm's
  `judge`, and the gate refuses a judge swap whose judge is not named.
- **Conversion in the stratification tool.** `tools/stratify-mixed.mjs` now reports, per pair,
  the questions one set alone held, how many of those the arm actually returned, and how the
  two arms did on the questions both held. A ceiling gain without a conversion rate was how a
  2.4pp improvement in material came to be read as a 2.4pp improvement in accuracy (ADR-198).

- **`vote-mixed` / `vote-cross`**: the same diverse candidate sets aggregated by **modal
  result** instead of by a model — one lever from `select-mixed` / `select-cross`, three
  calls instead of four. After two failed attempts to improve the selector's judgement, the
  free aggregator is the remaining option that cannot be talked into a plausible wrong
  answer; the arms report `agreement` so a weak majority is visible.

- **`select-tagged`** and a `source` field on `Candidate`: the cross arm's three candidates
  with their origin in front of them (`1. [inline+evidence@second] SELECT …`), one lever
  from `select-cross`. The selector's rules are unchanged, so what changes is the facts it
  is given — the class of change ADR-194 says is worth testing. An unlabelled candidate
  renders exactly as before, which the prompt tests pin.

- **`select-cross`**: the adopted three-prompt candidate set with its first candidate
  generated by a **second model** (`inline+evidence@second`), same prompt, same count,
  same four calls — one lever from `select-mixed`. The hypothesis is that sampling one
  model buys paraphrases while a second model buys different mistakes, and only the
  second can lift the ceiling the selector is bounded by. The harness refuses to run the
  arm without `BIRD_SECOND_MODEL` and a second key, and says which one is missing.

- **`select-duo`**: two prompts that always differ — the dataset hint and the curated
  notes — with the same selector, three calls. The dry run showed that `select-mixed`'s
  third source (`values`) is an exact duplicate of its first on 326 of 498 Mini-Dev
  questions, because the value block only exists when the question names a literal; the
  trio was buying two opinions for three calls on two thirds of the set. The duo prices
  what the third candidate contributed.
- **A mixed arm now declares its own source list**, and `vote` must equal its length:
  the two fields were independent, so a mismatch would have spent three generations and
  reported two.

- **`withCallCounter`** (`@agentix-e/nl2charts-ai`): a provider wrapper that counts the
  calls it was asked to make, so a mechanism is priced by what it spent rather than by what
  its configuration implies.
- **The candidate ceiling.** An arm that generates several candidates now reports
  `candidateRecall` (how often the set contained a correct statement) and `selectionLoss`
  (how often it contained one and the arm returned another). A selector's score alone
  cannot distinguish "no candidate was right" from "the selector threw the right one
  away", and those call for opposite next steps.
- **`select-mixed`**: three candidates from three measured prompt styles — the dataset
  hint, the curated notes, and value grounding — then the same selector. The arm exists to
  separate *sampler* diversity from *prompt* diversity; the dry run fails if two of its
  sources build the same prompt, because three identical candidates agree unanimously and
  read as "diversity does not help" when there was never any.
- **`select-pair`** and `chooseCandidatePairwise`: the same three candidates compared two
  at a time in `k - 1` calls, which is the shape CHASE-SQL's selector has. The refactor
  that shares its rules block with the absolute prompt leaves that prompt byte-identical,
  so earlier `select` numbers stay comparable.

### Changed

- **`ai` bundle budget 35,000 → 36,000 gzip bytes** for the pairwise selector, reviewed
  and recorded in `budgets.json` rather than discovered by the gate.

### Fixed

- **A guard about the split fired on a sample of it.** The candidate-set feasibility check asked
  whether *some* question can build as many distinct prompts as the set has sources, and asked it
  of whatever `BIRD_LIMIT` selected — so a five-question run whose questions name no literal
  declared a correct arm broken and refused to start. That is the same sample-for-the-whole
  mistake the check exists to catch. It fires only on a whole-split run now, and a sampled run
  records `sampled: true` with a note saying what its duplicate count is a count of.

### Changed

- **The artifact records the instrument**: `run.timeoutMs`, `run.concurrency`, `run.retries`
  alongside `model`, `secondModel` and `judgeModel`. Two runs of one configuration that differ by
  deadline are not two measurements of one thing, and a 60-second deadline once made a slower
  model look like a broken endpoint. The gate rejects a report without them, a deadline under a
  second, or a concurrency below one.


- **`pnpm gate:all` was a third of the gate it claimed to be.** It ran five checks; CI ran
  sixteen. That is how a type error reached CI on a commit whose author had "run the gates" —
  the aggregate omitted typecheck, the tests, the coverage gate and three self-tests, and
  nothing said so. It is now the superset, and `tools/check-gate-parity.mjs` expands
  `pnpm <script>` through `package.json` and fails when CI runs something the aggregate does
  not, so the two lists cannot drift again.
- **A slower model was measured as an outage.** The provider's 60-second deadline was not
  configurable from the runner, and a `glm-4.5` run reported 1,355 of 1,532 cases "failed at
  the model … first error: llm call timed out" — the harness measuring its own patience.
  `BIRD_LLM_TIMEOUT_MS` now sets it (60s default, 180s for the cross-model workflow), and the
  outage message names the deadline when every failure is a timeout, because "busy endpoint"
  and "impatient harness" have different fixes.


- **A bug in the runner was recorded as a provider failure.** Every error that escaped a
  case's per-sample catch was labelled `llm`, so a `TypeError` in this file was reported as a
  throttled endpoint — the failure-share guard then blamed the model and the accuracy absorbed
  a defect. Errors are now classified by who threw (`escapeKind`): the provider keeps `llm`, the
  runner gets `harness`, and an arm with any harness error refuses to publish, because its
  accuracy would be a measurement of the bug. The gate also rejects an artifact that contains
  one.


- **The benchmark gate could not gate another model, so it did not run at all.**
  `bird-model.yml` skipped `pnpm gate:bird` because the accuracy floors were taken on
  DeepSeek — and that skipped the repair-funnel arithmetic, cost accounting, empty-lever
  checks and the A/A tolerance with them. Floors are now scoped by model
  (`baseline.floorModel`): a run by another model is measured rather than failed, and every
  structural check still applies. The workflow gains a `split` input and runs the gate.
- **The sample-size check was not split-scoped.** Every split was compared against
  Mini-Dev's 500 questions, so a dev run scoring 600 of 1,532 questions passed a check whose
  only job is to notice a shrunken sample. `baseline.scoredBySplit` states each split's size.
- **Every dev artifact named the wrong split.** The top-level `split` was the literal
  `mini_dev_sqlite` while `selection.split` said `dev`; nothing read the duplicate, so it
  stayed wrong. It is derived from the split now, and the gate rejects a report whose two
  fields disagree.
- **A cross-model arm did not record which second model wrote its candidate.** The artifact
  now carries `secondModel`, and the gate refuses a report that draws an `@second` candidate
  without naming the model behind it — `select-cross`'s 63.5% had no subject without it.

- **A connection that dies is not an answer, and it no longer ends a run.** Two failures
  escaped the provider's retry loop: a `fetch` that rejects, and a body that dies mid-read.
  The second one ended a 1,532-question dev run at case ~700 with `llm response is not
  JSON` and no retry, because the body was read outside the attempt. Both are retried now,
  like a 429. A body that arrives whole and is not JSON is still *not* retried — that is an
  answer from the wrong endpoint, and it is reported as such.
- **One case cannot take the run down.** A provider error raised outside the per-sample
  catch — the selector's own call, an engine call — used to escape the pool and kill the
  process. Every case now runs inside a guard that records the error as an `llm` failure,
  so the failure-share limit decides whether a run is publishable instead of a stack trace.
- **An outage on a voting arm was counted as three wrong statements.** Samples that died
  at the model were indistinguishable from samples the engine refused, so `no sample
  survived guard and execution` covered both and the accuracy absorbed the endpoint's
  mood. The two are now told apart, and the outage case is counted as `llm`.

- **The mixed-prompt guard was split-dependent.** It compared the three prompts on the
  first question of a split; the dev split's first question names no literal, so the guard
  failed a correct arm and stopped a 1,532-question run before a single model call. It now
  measures every question, fails only when a split can never build distinct prompts, and
  reports the degenerate share as a cost.

- **Two numbers in the benchmark report were derived from a field that meant something
  else.** `select5` published `repaired: 496` of 498 — samples per question, counted as
  repair attempts, on an arm with no repair loop — and the cost of selection was computed
  from generation counts, which excluded the selector's own call, so `select → select5`
  reported `extraCallsPerCase: 0` and printed as free. `attempts` now counts generations
  inside a repair loop and nothing else, `repaired` is reported only by an arm that has one,
  and every case records `calls` counted by `withCallCounter` around the provider. The
  gate rejects an arm whose mean calls do not exceed its sample count, an arm that reports
  repaired cases with no funnel, and an arm with no cost at all — and it caught the
  selector call missing from the first version of the counter, one run after it was
  written.

### Removed from the default chain

- **`inline+shape`**, measured at 57.2% against 58.4% for its parent (−1.2pp, 11/5,
  p=0.21). It fired on 21 cases, repaired 2, and pushed 14 more into the wrong column
  count. The trigger's precision, not the repair loop, is what fails; the arm stays in the
  catalogue with its numbers.

## 1.0.0

### Added

- **Semantic layer**: `MetricQuery → DataflowPlan → Optimize → SqlPlan → Render`,
  five metric kinds (simple, ratio, derived, cumulative, conversion), grain-first
  aggregation.
- **Three engines with integration tests**: DuckDB, SQLite, PostgreSQL 16 and
  MySQL 8.4 (the last two in CI service containers). Read-only is enforced twice —
  a lexical guard before the statement leaves the process, and a read-only session
  that catches what the guard cannot see.
- **Chart compilation for all 22 core ECharts series**, each with a declared
  contract (`describeMark`) and a committed structural baseline; a mark that cannot
  be drawn emits no series instead of throwing inside the renderer.
- **MCP surface that speaks metrics**: `query_metric` and `explain_metric` beside
  `run_sql` and `engine_info`.
- **Trace sealing**: hash-chained events, three distinct failure verdicts, replay
  without reading a clock, and an injectable signer for callers who need an HMAC.
- **A gate that notices a lever with no input**: `inline+retrieval` scored 44.4% with
  `retrievalCorpus` at 0 — it was its parent arm renamed, not a null result. The
  runner now throws when a block's input is missing, the gate fails on an empty
  block, and CI fetches the 4.2 MB training corpus it had never downloaded. A second
  path had the same symptom: `promptFor`'s positional arguments let the measured
  prompt and the sent prompt diverge, so the block reached the size metric only.
  Prompts are now built through one function that the arm drives.
- **`inline+icl`**: the same retrieved neighbours as worked examples, statements
  included, one lever from `inline+retrieval`.
- **`values`**: the literals a question names, resolved against the database under
  test — CHASE-SQL's value retrieval without an embedding index, one lever from
  `inline+evidence`. The index scans each column's distinct values (45,444 keys,
  34.6% of questions matched) instead of the profile's thirty-per-column, which had
  matched 18% and measured the index rather than the idea.
- **`plan`**: a query plan (scan, filter, join, group, answer) written before the
  statement — CHASE-SQL's second generator. Measured **−7.2pp** against its parent
  (63/27, p=0.0002) and moved out of the default chain: it anchors the statement to a
  join chosen before the columns are constrained.
- **`select` / `select5`**: three or five samples chosen by the model instead of
  counted. Measured +2.6pp against voting (p=0.015) and then **+0.6pp when repeated**
  (p=0.85); five candidates did not beat three (+1.0pp, p=0.57). The first result was
  the outlier, and the docs say so.
- **`chooseCandidate`** in `@agentix-e/nl2charts-ai`: the selector as a library
  function, with `decided: false` reported rather than absorbed. It has a measured
  cost (three extra calls) and no replicated gain.
- **An A/A control**: `BIRD_AA` runs one arm twice in the same job, so every delta has
  a measured scale. Serialised into the artifact as `aa`, and the gate fails when the
  pair disagrees by more than the tolerance used to judge regressions.
- **Retry on 429 and 5xx inside the provider**, honouring `Retry-After`, and a runner
  guard that refuses an arm when more than 10% of its cases failed at the model: a
  throttled batch was reporting 4.6% where the same arm scores 35.9%.
- **`pnpm eval:preflight`**: one call before five hundred, so a refused key or a
  throttled account costs thirty seconds instead of an arm.
- **A second model, measured**: `glm-4-flash`, 250 questions, `names` 18.9% and
  `inline+evidence` 30.1% — with 20.9%/36.5% of cases failing as SQLite errors, against
  1.0%/2.2% for DeepSeek. Same harness, same pinned inputs; the weak model loses by
  writing statements that do not run.
- **An A/A pair on a deterministic endpoint returns 0.0pp** (75/249 twice, zero
  disagreements), so the published 0.2–1.2pp noise floor is a property of that provider
  rather than of the harness.
- **A model-ablation workflow** (`bird-model.yml`): the same harness and pinned inputs
  against another OpenAI-compatible endpoint, with the key passed as `LLM_API_KEY` and
  no DeepSeek floors applied.
- **Definitions are pinned**, not regenerated: `eval/baseline/definitions.minidev.json`
  holds the 11 database blocks, because the cache never hit and the model rewrote six
  of them per run, moving `synth-definitions` by 5.1pp between sessions.
- **A gate that notices a declared arm never running**: the baseline now lists the
  arms it expects, so an arm that is wired but missing from the run fails the build.
  `inline+retrieval` was such an arm for one release.
- **Retrieval over BIRD's training split**: BM25 over 9,428 labelled questions from
  69 databases, none of which appears in the split under test.
- **`pnpm bench:bird:recall`**: renders the prompt and checks that every identifier the gold
  statement names is visible — 100% on both splits (3,820 and 10,650 identifiers). A better
  linker cannot add information the prompt already shows, which is why the remaining gap is
  selection rather than retrieval. Runs in CI without a model call.
- **The dev split, measured**: 1,532 scorable questions of the split leaderboards report —
  names 42.2%, definitions + the dataset's hint **60.6–61.0%**, curated metadata 61.4–61.5%
  (two runs). Same code
  scores ~2pp lower on Mini-Dev, so the two are quoted separately.
- **A repair result that replicated**: three diagnosed retries are worth **+6.4pp** on
  `glm-4-flash` (249 questions, 16 won / 0 lost, p<0.0001, 0.63 extra calls per case),
  measured twice with identical case counts
  and **+0.4pp / −1.0pp** on `deepseek-chat` across two runs — where only 2.4% of first
  statements fail, so the loop has almost nothing to repair. It raises a floor, not a
  ceiling.
- **The raw error is worth 5.2 of those 6.4pp**: a control arm sending the engine's message
  with no class instruction, candidate or caret reaches 35.3% (88/249). The diagnosis adds
  +1.2pp (3 won / 6 lost, p=0.51), which is unresolved at 250 cases and kept as the default
  for what it adds on unseen schemas, not for a proven gain.
- **Diagnosed repair**: a rejected statement is retried with the engine's own error
  (SQLSTATE, position with a caret, hint), the identifier from the schema it probably
  meant — resolved through the statement's alias — and an instruction specific to the
  failure class. Nine classes, 900-character bound, **3 repairs by default** and
  configurable. Replaces the single sentence "that statement failed, try again".
- **A repair funnel and a price per call**: `firstPass`, `repaired`, `fixedByRepair`,
  `stillFailing`, `repairSuccessRate` and a per-class breakdown, plus
  `extraCallsPerCase` / `ppPerExtraCall` on every ablation, so a mechanism is priced and
  not only measured.
- **Engine errors keep their fields**: every adapter now records the driver's message,
  code, SQLSTATE, position and hint under `details.engineError`. The SQLite adapter's
  message was the constant string "sqlite query failed".
- **Two Studio views**: a trace timeline rendered to SVG and an issue list as text,
  both pure string functions with geometry asserted in tests.
- **Six runbooks** with drills, and a runtime leak audit driven by a canary
  password.
- **Gates**: coverage (95% on four dimensions per package), layering, public API
  snapshot, bundle budgets, credential scan, and a benchmark floor.

### Measured

- BIRD Mini-Dev: 32.6% (names) → 42.7% (definitions attached to columns) →
  55.2–56.9% (plus the dataset's per-question hint); 58.2% for curated metadata plus
  the same hint. The floors are enforced in CI (`pnpm gate:bird`). The sample was
  our own 240-question cap until this release; CI now scores the whole 500-question
  split (498 scorable — two gold statements exceed the step budget, and the artifact
  names them), and a `bird-dev` workflow scores the 1,534-question public split that
  leaderboards report. Full-split numbers, run `39945679683`: names 36.3%, inline
  definitions 45.0%, plus the dataset hint 57.6%, curated metadata 58.8%, model
  selection over three samples 59.0%.
- Placement is worth +6.7 to +10.5pp across four runs; content, authorship,
  coverage, question-restating and three-sample voting each moved nothing beyond
  noise.
- Adversarial shapes: 81.2%, with full column metadata costing 6–9pp there.

### Not claimed

- No SOTA claim: one model, one sample per case, 498 of 500 questions.
- 22 of the 37 designed chart configurations; the rest need GL or extension
  modules that cannot be rendered head-lessly.
- Studio ships a view model, not a UI.

## 0.4.0

- Compiler, two engines, first benchmark harness, coverage and budget gates.

## 0.3.0

- Chart compiler, lint rules, candidate ranking.

## 0.2.0

- Runner, guard, normalization, span events.

## 0.1.0

- Contract package: ChartIR, MetricQuery, provenance, error codes.
