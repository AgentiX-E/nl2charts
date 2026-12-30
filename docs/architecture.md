# Architecture

## Layers

```
T0  contract     spec
T1  runtime      core      ai        node      chart
T2  access       mcp       studio
T3  development  devkit
T4  leaf         openui
```

`spec` holds types and schemas and depends on nothing. `core` holds execution
and depends only on `spec`. `ai` holds the model layer and depends on `core`.
`node` holds native bindings and depends on `core`. `chart` is a pure function
library over `spec`. `mcp` and `studio` are entry points. `devkit` is the only
package that may be used exclusively by tests. `openui` is a leaf: it reads
`spec`, `core` and `chart` to project them onto a generative-UI host protocol,
and nothing reads it back.

## Dependency rules (enforced)

```
spec ─┬─ core ─┬─ ai ─── mcp
      │        ├─ node
      │        └─ devkit
      └─ chart
studio ──HTTP──► host
```

Forbidden, and checked in CI by `tools/check-layering.mjs`:

| Edge | Why |
| --- | --- |
| `core → node` | would force a native binary on every browser user |
| `core → ai` | would force an LLM SDK on every SQL-only user |
| `core → chart` | would force ECharts on every SQL-only user |
| `chart → core` | the chart path must work without a database |
| `spec → anything` | the contract must be the bottom of the graph |
| production → `devkit` | test utilities must not ship |
| `studio → core` | the admin UI must talk over HTTP, not import a runtime |
| anything → `openui` | a kernel package that imported the presentation adapter would carry a UI host's vocabulary — the one edge the whole separation exists to prevent |

## The browser/Node split

`core` is the only package with a dual runtime, and it achieves that with
subpaths and a zero-IO root entry:

```
@agentix-e/nl2charts-core                  pure logic: guard, normalize, runner contract
@agentix-e/nl2charts-core/guard            the lexical guard
@agentix-e/nl2charts-core/normalize        canonical values and row hashing
@agentix-e/nl2charts-core/negotiate        local / remote / reject routing
@agentix-e/nl2charts-core/semantic         four-stage metric compiler
@agentix-e/nl2charts-core/conversation     session turns, fold and content digests

@agentix-e/nl2charts-node                  Node bindings
@agentix-e/nl2charts-node/duckdb           native DuckDB
@agentix-e/nl2charts-node/cache            content-addressed file cache

@agentix-e/nl2charts-ai                    model layer
@agentix-e/nl2charts-ai/linking            schema linking
@agentix-e/nl2charts-ai/llm                provider factory
```

This is enforced by five checks, not by convention:

1. **PLT1** — the browser bundle of `core`'s root entry must not reference
   `node:` builtins.
2. **PLT2** — its import graph must not contain `pg`, `mysql2`, `better-sqlite3`
   or `@duckdb/*`.
3. **PLT3** — its published declarations must not import driver or `node:` types
   (a type leak makes consumers fail with TS2307 even though the runtime works).
4. **PLT7** — its graph must not contain `ai` or an LLM SDK.
5. **PLT4/PLT5/PLT6** — dependency direction, no orchestration in the binding
   package, and cross-copy identity through `Symbol.for`.

PLT1/PLT2/PLT7 are decided from an esbuild **metafile**, not by searching the
output text: a tree-shaken import never reaches the output, so string matching
would silently pass a broken package. The checker is itself mutation-tested —
seven deliberate violations must each turn the corresponding check red.

## Semantic compilation

```
MetricQuery
   │ Plan       resolve names, joins, grain; refuse ambiguity
   ▼
DataflowPlan   read / aggregate / join / compute / window / project / sort / limit
   │ Optimize   deduplicate reads, collapse projections, merge limits
   ▼
DataflowPlan'
   │ Lower      one CTE per node
   ▼
SqlPlan
   │ Render     quoted SQL
   ▼
SQL
```

Two invariants are enforced by construction rather than by review:

1. **Grain first.** A measure is aggregated at its declared grain before any
   dimension table is joined, so a one-to-many join cannot inflate it. The
   benchmark reproduces a 3.00x inflation for a hand-written join and 0x for the
   compiler.
2. **Filters cannot be swallowed.** A query filter on a related table pulls that table
   in through its join path (inner join when filtered); a filter whose only path crosses a
   one-to-many step becomes a correlated `EXISTS` semi-join on the base read, so it asks
   whether a matching related row exists without ever multiplying the measure.

The optimizer is measured, not asserted: 200 generated queries are executed with
and without it, and every pair must produce identical result sets. It currently
removes 34.1% of the CTEs on that set.

## Request flow

```
question
   │
   ├─ linkSchema(question, schema)            3 recallers, RRF fusion
   ├─ buildSqlPrompt                           rules + schema card
   │                                            + structural semantics
   │                                            + evidence hint
   ├─ provider.complete()                      OpenAI-compatible, pluggable
   ├─ extractSql()                             fenced or plain
   ├─ inspectSql()                             lexical guard
   │     └─ rejected → repair prompt → retry (bounded)
   ├─ execute()                                optional: the caller's engine
   │     └─ rows == 0 → value lookup (no call) → grounded adopt, else one retry (separate budget)
   └─ runner.sql(sql)
         ├─ inspectSql()                       again: the guard is not optional
         ├─ withRowLimit()                     cap + 1 for truncation detection
         ├─ engine.run()                       native or WASM
         ├─ canonicalRow()                     cross-runtime equality
         └─ onSpan() / observability          stage/llm/transport events, failure isolated
```

The guard runs twice on purpose. The pipeline's check explains a rejection to
the model; the runner's check is the one that protects the engine, including SQL
that came from somewhere else.

The same observability contract lives in `spec` (`ObservabilityOptions`, `StageEvent`,
`LlmCallEvent`, `TransportEvent`, `FailureEvent`, `ObservabilityEvent` and
`createMetricsCollector`) so `core`, `ai`, `mcp` and the HTTP provider report into one
event stream without adding a dependency edge. Stage events nest by `parentSpanId`
(`retry` spans own the retried `plan`/`execute`/`classify`/`render` stages), failed stage
ends are also delivered to `onFailure` with a `terminal` flag, and every handler call is
isolated so observation never fails a query. `RunnerConfig.onSpan` remains as the legacy
per-execution sink. A host-side connector fixture (`test/fixtures/microglia/bridge.ts`, not part of any published
package) consumes that same stream to drive an external memory flywheel (one task per trace,
one run per attempt, failure-class outcomes, recall only after a failed attempt) without
importing it; the product only carries the generic hooks. It is documented in
[guide 78](guide/78-microglia-connector.md).

## Engines

Two engines ship, both in `@agentix-e/nl2charts-node`:

| Engine | Backing | Notes |
| --- | --- | --- |
| `duckdb-native` | `@duckdb/node-api` | the default; columnar, reads Parquet/CSV, and can attach SQLite through its extension |
| `sqlite` | `node:sqlite` (lazy import) | single file, opened read-only by default |

Everything above them sees `Engine` (`id`, `dialect`, `run`, `close`). The
semantic compiler renders dialect-neutral SQL and a per-dialect renderer is a
plan visitor, not a second compiler.

The SQLite adapter documents a runtime limitation instead of hiding it: until
`node:sqlite` exposes `setReturnArrays()`, duplicate output column names collapse
and an empty result cannot report its columns. That is why the external benchmark
executes statements through the reference driver (Python's `sqlite3`) rather than
through this adapter — the judge must compare tuples, and a judge that silently
loses a column would be measuring its own bug.

## Graph query

SPARQL and Cypher are a second *kind* of statement, not a second pipeline. The
same `Engine` shape executes them, so the guard, the row cap, the timeout, the
classifier and the renderer above them never learn which dialect produced a row.

```
spec/graph          GraphSchema | OntologySchema | Plan | ResultEnvelope | GraphAnswer
node/graph          createSparqlEngine — SPARQL over a triple store (Oxigraph adapter, optional)
                    createCypherEngine — Cypher over a property-graph store (LadybugDB adapter via
                    `lbug`, optional; any `CypherDriver` injectable)
node/graph-remote   sparqlHttpPort | cypherHttpPort — the same two ports over HTTP, no driver
ai/graph            generateSparqlPlan | generateCypherPlan → ask()
mcp                 ask_sparql | ask_cypher
devkit              GRAPH_GOLDEN_CASES + runGraphGolden
```

Each piece is a subpath, not a package, and the drivers are `import()`-ed: a
deployment that only writes SQL pays for neither an RDF store nor a graph
database, and neither reaches a browser bundle. They are also **optional
dependencies**, so installing `-node` does not install a graph engine at all, and
a missing driver is a refusal that names the package rather than a
module-not-found at import.

The product names no engine at the type level. `CypherDriver` is two constructors —
`Database` and `Connection` — which is the whole surface every embedded openCypher
binding exposes (Kùzu 0.11.3 and its maintained fork LadybugDB 0.14.3 share it),
so `createCypherEngine({ driver })` runs on a binding this package never shipped.
A store that is not embedded is a *port* (`GraphDbPort` / `OntologyDbPort`) and is
reached over HTTP by `graph-remote`, which is the only place a URL is a backend.

Generation is schema-driven and has no vocabulary of its own. A question naming a
class, a relationship or a property that the schema does not declare is refused
(`NL2C_E_UNSUPPORTED_QUESTION`) rather than mapped onto the nearest predicate the
schema happens to have — a fallback to "the first predicate" turns *how many
dragons* into a count of cities, which is a wrong answer wearing a right answer's
clothes.

Classification reads the *observed* envelope, never the generator's declared
kind. This is why the generator's declarations are constrained: a two-column
result is a `SERIES` by observation, so a rule that emits `name` plus one measure
must declare `SERIES`, and a `TABLE` needs a third column. The golden set caught
both a Cypher rule and a SPARQL rule declaring `TABLE` for two-column results;
the fix was in the rules, not in the classifier, because the classifier was right.

Three runtime facts are load-bearing and were found by running the engines rather
than by reading their documentation:

| Fact | What it costs if assumed otherwise |
| --- | --- |
| Oxigraph frees with `store.free()`, not `close()`, and its type definition omits it | a store that is never freed keeps a WASM heap per engine |
| An embedded Cypher binding's `getAll()` is async; a synchronous read returns no rows | every query would look empty |
| A Cypher `REL TABLE` has no `id` column | writing one during fixture load fails every edge insert |
| Every Cypher `QueryResult` is a native handle and must be `close()`d | **the process dies with SIGSEGV at exit** — after every test has passed |
| A read can throw *after* the statement ran, while rows stream | found in round 344 by a driver fake whose `getAll()` rejected: the error reached the caller untyped, outside the code set every refusal is mapped through |

The last one is the reason `test/graph-engine-exit.test.ts` exists. It runs a
fixture in its own process and asserts the exit code, because an unreleased
result set is invisible to an assertion: the run passes, then the process exits
139. It was found at 15/15 reproduction, and the guard is mutation-checked —
removing one `close()` makes both of its tests fail with `SIGSEGV`.

### The gate is inside the engine, not in its callers

`inspectGraphStatement` existed, was exported, had twelve tests and was called by
nothing. `run` documented "a read-only statement the caller has already gated",
and no caller gated: `CREATE` and `DETACH DELETE` reached a real embedded database
and changed it — a node count measured at 1, then 2, then 0. A guarantee every
caller must remember is not a guarantee, so `run` now refuses at the door with
`NL2C_E_GUARD_REJECTED`.

The same round turned the guard into a lexer. The first version matched keywords
against the whole text after blanking literals and `<…>` IRIs, which cannot tell
a token class from a substring:

| written | is | the substring test said |
| --- | --- | --- |
| `PREFIX ex: <…> SELECT …` | a declared-prefix query | `unclassified-statement` |
| `?s ex:p ?o ; ex:q ?r` | one group graph pattern | `multiple-statements` |
| `ex:delete` | a prefixed name | `banned word: delete` |
| `?add` | a variable | `banned word: add` |

Every row is a query a caller writes, and the last two would refuse a legal one.
The fix is eight token classes and a bracket depth, not a wider allow-list: the
statements a caller may write are unbounded, the token classes are eight. The
invariant is also per statement rather than per call — `SELECT …; SELECT …`
writes nothing and is accepted, `MATCH …; CREATE …` is refused on its second
statement — which keeps the multi-result-set release path reachable instead of
leaving it as dead code standing behind the SIGSEGV fix above.

### Two result shapes, and a subset that is measured

A graph statement does not always produce a binding table. `SELECT` does; `ASK` produces a
boolean; `CONSTRUCT` and `DESCRIBE` produce quads. The adapter treated every element as a
binding map, so a `CONSTRUCT` threw `TypeError: binding.keys is not a function` — a raw
JavaScript error escaping the typed error surface, in the one shape the envelope's `triples`
field exists for. And because an empty result is `[]` for a `SELECT` and for a `CONSTRUCT`
alike, the shape cannot be inferred from the payload: `graphStatementHead` reads the head word
and each branch below it is reached by its own head.

The column set has the same problem in the other direction. A SPARQL solution omits a variable
it leaves unbound, so "the keys of the first row" is a fact about solution order: measured, a
`SELECT ?s ?c … OPTIONAL { … }` returned one column named `s` and dropped `c` from every row
that bound it. Columns now come from `sparqlProjection` — read by the same lexer the guard uses
— unioned with whatever the rows bind, and a projected variable no row binds is a `null` cell
rather than an absent column.

What the subset *is* stopped being a sentence. `packages/node/test/graph-conformance.test.ts`
runs 95 statements against the real engines with a verdict per statement — answers (76), refused
at the door (15), typed engine error (3), unsupported by this adapter (1) — and a sentinel read
afterwards proves the store is unchanged by every refusal. Two rows of that corpus are the
reason it exists: `CONSTRUCT` threw, and a multi-label pattern answers. `(:City:Country)` is an
intersection in openCypher and a union in both embedded engines — 3 and 2 rows for the two label orders on a graph
where no node carries both — so it is refused with `NL2C_E_NOT_SUPPORTED` instead of answered.

Three differences this engine has cannot be refused, because they are syntax the language
shares: `substring` counts from 1 where openCypher counts from 0, `id(n)` returns an internal
offset, and a bare relationship projects the engine's struct. None throws and none is empty, so
each is pinned by a test that spells out the observed value: a difference that is documented but
never re-measured is a rumour.

The corpus found the same disagreement one layer up, where no engine is involved. The generator's
catch-all rule emitted `MATCH (n:City) RETURN n` and declared `GRAPH`; measured, that statement
observes one column of node structs and classifies as TABLE, and the answer read *"Table of 2 rows
and 1 column: n"*. The declaration was false on every question that reached the rule, and the
golden set never asked one — which is the shape a green build hides best. The rule now emits a
table whose width it controls (`labels(n)`, the schema's first name, its first measure), because
the classifier reads width: a rule that does not control its width cannot declare a kind.

That defect has a second lesson, and it is the one this round acted on: the case list could not say
*which rules have no case*. Nine cases passed while two of the nine rules had none — the SPARQL
`ASK` rule and the SPARQL catch-all — and nothing could report it, because a case did not name the
rule it was for. A rule is a predicate over questions, so a rule no question reaches runs zero
times, and zero times is not a percentage: the four coverage dimensions were 99.59/98.37/100/99.59
while two rules were unexercised. Every case now pins `expect.intent`, every reading records the
intent the pipeline actually used, and `uncoveredRules` compares the two sets against
`graphGeneratorRules(dialect)`. A case that still passes status, kind, text and query because a
rule reordered above it now claims the question is reported as *answered by a different rule* —
the quieter way a case stops testing what it was written for.

The same round closed the matching rule underneath generation: `namesWord` began with `includes`,
so "velocity" named the label `City` (v-e-l-o-**city**) and a question about speed was answered
with a table of cities. The docstring had promised whole-word matching since the rule was written;
the code did not keep it, and no test asked. A vocabulary test that is a substring test answers
questions it did not understand and says so nowhere.

**A rule table is a floor, not a ceiling.** The deterministic generator answers the questions its
nine rules were written for and refuses the rest, and a refusal is where a model can be asked:
`createGraphLlmGenerator({ provider })` turns the question plus the schema's DDL into a plan, and
`delegate` on `createGraphAsk` decides when it is reached. `llm-first` — the default — spends one call per
question; `rules-first` spends one only on a refusal. Which of the two a deployment should ship was
measured rather than assumed: `eval/graph/` runs every arm — rules, rules-then-llm, llm-first — on
the same twenty human questions from the LDBC corpus and compares executed results rather than
strings. Three samples per arm: `rules-first` agreed 7.00 times, `llm-first` 16.67, for ¥0.0198
against ¥0.0397 — and the seven were the model's, because every question the table placed on its own
was wrong (0.00 of 20, ten answered, ten refused). Per correct answer the cheap arm is the dearer
one, ¥0.0028 against ¥0.0024. The rule table's cost is not only the calls it saves; it is also the
questions it answers wrongly with confidence, which the model behind it then never sees.

The delegated plan is checked before it is executed: one statement, read-only, and a kind the
classifier can observe. Vocabulary is deliberately *not* checked here. The engine's binder already
names a table that does not exist, and a text-level word list in `ai` would be a second, weaker copy
of the schema — the same mistake round 289 found in the fixture loader, made from the other side.

Two defects fell out of wiring the arms up, and both were declarations that disagreed with what the
pipeline observed:

- `numericNamed` fell back to the schema's *first* numeric property when a question named none. "What
  is the total of cities?" then returned a number about a column nobody mentioned — the same silent
  wrong answer as the substring vocabulary test, one layer up. It now refuses, which is what the
  SPARQL side had always done.
- `envelopeOf` and `cypherSchemaOf` each dropped a fact. A graph that arrived as `entities` was
  classified `GRAPH` and then rendered as "0 nodes", because the text card counted only rows and
  triples. And a schema read off a fixture said every table had every column, so the generated DDL
  claimed `Post` had a `firstName`. `SchemaProperty.labels` now carries the attribution; the prompt
  and the tables agree, which is the only thing that makes a model's query executable.

A layer below that one has the same shape: **the words in a schema are data, and the syntax around
them is not.** Round 289 started from a probe — a node with a property called `order` — and the
embedded engine then in use (Kùzu 0.11.3)
answered with a parser exception on `CREATE NODE TABLE … order INT64 …`. Four defects came out of
that one observation, and they are one defect seen from four sides:

- The fixture loader interpolated labels, relationship types and property names raw into DDL and
  DML. A reserved word, a punctuation mark or an empty name made the fixture unloadable, and the
  error was a parser sentence about a column the caller had written correctly.
- A node property called `id` collided with the fixture's own node key, producing "Duplicated column
  name: id" — a sentence about a name the caller wrote *once*. Round 289 refused such a fixture up
  front, naming the node; round 298 removed the cause instead: the key the adapter adds is `__key`,
  a name no data declares, so a fixture's `id` (LDBC spells it `ID`, and `RETURN p.id` is the
  commonest projection a Text2Cypher corpus carries) is a property like any other.
- The generator emitted the same raw words, so quoting the fixture alone would have produced two
  vocabularies that agree until a caller's word is `Order`. `quoteCypherIdentifier` lives in `spec`
  and both sides call it: a query is executable only if the table and the query were named the same
  way, and that is a contract between two packages, not a detail of either.
- The catch-all derived a column called `label` from `labels(n)`; a schema with a property of that
  name projected two columns with one name and the engine refused the statement with a binder error on
  every call. The derived column now takes the first free suffix (`label_1`); the caller's column
  never moves.

Two smaller findings belong to the same family. Quoting is unconditional rather than conditional on
a reserved-word list, because that list belongs to the engine version: `order` is a column name to
every reader who is not a parser. And a fixture node that declares two labels used to be inserted
under `labels[0]` only — the second table was created and left empty, so `MATCH (n:Capital)` answered
0 for a node the fixture said was a Capital. It is inserted under every label now, and a
relationship endpoint is documented as the node's first label.

## Evaluation

Three harnesses, each with a control that must fail if the harness is wrong:

| Harness | Data | Control |
| --- | --- | --- |
| `pnpm bench` | 20 fixtures, template baseline | oracle 100%, empty 0% |
| `pnpm bench:live` | 210 generated questions, live model | gold pre-execution, 3 repeats, self-flip count |
| `pnpm bench:bird` | BIRD Mini-Dev subset, live model | gold pre-execution, self-consistency, negative control |

`bench:bird` adds two properties the others do not have:

1. **Gold runnability is a metric.** A gold statement that does not execute is
   reported and excluded, never scored as a model failure.
2. **Two judges.** The official BIRD rule is `set(predicted) == set(gold)` over
   tuples (`evaluation/evaluation_ex.py`), which collapses duplicate rows. A
   strict multiset judge runs beside it, and the difference is published as
   "duplicate credit" rather than argued about.

A third artifact, `eval/out/duckdb-portability.json`, executes the same gold
statements on DuckDB and reports what survives. It is a census, not a gate.

`bench:bird:stability` measures the noise floor: 60 cases asked three times, and
the share that disagree with themselves (8.3% on the current slice). Without that
number a 2pp delta is a story, not a measurement — which is why the schema linker
and the repair loop are reported as "no measurable effect" rather than as wins.

### The harnesses are measured too

Everything in `eval/` was, until recently, outside the coverage scope, so the code that
produces every number above could lose coverage with nothing noticing: measured directly it
was 49.5% of lines. `pnpm gate:eval-coverage` measures it with its own config and compares
every file against `eval/coverage-ledger.json`. The rule is direction rather than a
threshold: a file may not measure lower than the ledger says, a file that stops being
measured is a failure, and a file measured without an entry is a failure. The command also
prints how far each dimension is from 95%, so the remaining work is a number on every push
rather than a sentence in a plan.

Each harness is a function returning a report plus a `main` that prints and returns an exit
code. That is what makes the controls testable: `runPreflight` is driven against a local
endpoint that answers, refuses, and answers too slowly; `runHarness` and both ablations run
against the real DuckDB fixtures; `profileDatabase` runs against a real SQLite file.

The BIRD runner (`eval/bird/run.ts`) needed one more step, because its parts are not
independent scripts. It is now a pipeline of values rather than one `main()`:

| Function | What it owns |
| --- | --- |
| `resolveLayout(env, root)` | every path a run reads or writes, as a value instead of a module constant read at import time |
| `resolveSettings(env, argv, root)` | the arm chain, the sample size, the harness knobs, the second model — a pure function of its arguments |
| `prepareRun(settings, io)` | dataset, schemas, blocks, schema fidelity, gold execution, and the controls, all before an arm runs |
| `runArm(prepared, name, io)` | one arm over every case, its guards, its artifact row and its printed line |
| `pairedComparisons` / `caseRows` / `failureSection` | the paired tests, the resolution each delta is read against, and the per-case rows a stratum needs |
| `evaluateGate(report)` | the thresholds, returned as a list of problems rather than set as an exit code |
| `runBird(settings)` | the whole run, from prepare to a written artifact |
| `main(env, argv, root)` | nine lines: resolve, run, gate, exit code |

`test/bird-run-e2e.test.ts` then drives `main` itself: a BIRD-shaped dataset in a temporary
directory (questions, table file, description CSV, a real SQLite file), a loopback
`http.Server` speaking the OpenAI chat shape, and the real Python oracle. The endpoint decides
each answer from the prompt, so one server plays a correct model, a wrong one, one that returns
no rows, one that is refused, and one that is too slow — and the same `main()` the workflow
calls produces an artifact each time. That is the difference between a guard that is written
and a guard that is known to fire.

One measurement changed meaning in the process, which is worth recording: the file's *branch*
ratio was 90.8% before this round and 90.9% after, while the number of branch sites v8 counted
went from 196 to 685. An unexecuted body reports fewer sites, so the earlier ratio was taken
over the part of the file that happened to run (ADR-216).

The other three entries followed the same shape, and the same rule applied to them:

| Entry | Before | After (lines / functions / branches) |
| --- | --- | --- |
| `eval/bird/stability.ts` | 0% | 99.0 / 100 / 98.6 |
| `eval/live/run.ts` | 0% | 99.4 / 100 / 99.1 |
| `eval/adversarial/run.ts` | 0% | 98.7 / 100 / 96.9 |

The last two entries, driven the same way:

| Entry | Before | After (lines / functions / branches) |
| --- | --- | --- |
| `eval/bird/diagnose-corpus.ts` | 53.2 / 75.0 / 58.8 | 99.1 / 100 / 98.9 |
| `eval/bird/recall.ts` | 73.3 / 83.3 / 80.0 | 99.4 / 100 / 99.0 |

`eval/` as a whole is 99.3% of lines, 100% of functions and 97.2% of branches, and **all 28 of its
files** meet 95% on all four dimensions. Getting the last dimension there was not a matter of writing
more tests: every branch that was still uncovered lived inside a template literal or behind a guard
no fixture can produce, so the other side of it was *unreachable* rather than untested. Each one is
a function of its inputs now (`ablationLines`, `missLine`, `endsOf`, `equivalenceOf`, `fanoutRow`,
`semanticProblems`, `requireSemantic`, `resolvePreflightSettings`, `phrasing`, `uniqueById`), and
fallbacks that no input can reach were deleted instead of covered — a guard that cannot fire is not
a test target, it is a claim the reader has to verify. `bird/failure-shape.ts` had two (`?? 0` after
a statement already known non-empty, and after a counted row set); `bird/retrieval.ts` had two more
(`averageLength === 0 ? 1 :` and `idf.get(word) ?? 0`, which guard a state `retrieve` returns before
reaching); `bird/run.ts` had two (`arm.vote ?? 1` in the summary line and in the attempted-call
count, both behind a guard that already proved `vote` defined, now `ceilingColumn(vote, ceiling)`
taking a number). Every remaining short marker is named in the ledger on every push, which is the
only reason a number like this can be trusted later.

The last mile of `bird/run.ts` (93.1 → 96.5) came from the other direction: with the second
provider's quota back, the `@second` path stopped being describable and became executable.
`select-cross-judge` had never been scored end to end, `createProviders`'s fallback to the primary
URL had never run (every test that configured a second model also gave it a URL), and
`assertSecondModel` had four missing-setting combinations of which one had been read. The artifact's
`judgeModel` was written inline; it is `judgeModelName(arms, second)` now, where `null` means
"nobody judged but the primary model", not "no second model is configured".

Two readers now judge these numbers, and they answer different questions. The per-file ledger is a
*ratchet*: it fails a build when a file moves backwards from wherever the last commit left it, which
is the only thing that was enforceable when `eval/` stood at 49.5% of lines. A ratchet's floor is by
definition wherever it last was, so it can never say the group is good enough — that half is a
*floor*: `groupProblems` fails while any dimension of `eval/` is below 95%, and refuses to read a
group ratio whose denominator is zero, because a run that covered no line has not produced a
coverage figure (ADR-217). `--allow-regression` deliberately cannot record its way out of the floor:
a regression behind a reason is a fact about one commit, a dimension below the standard is a fact
about the harness.

Both of those files were also measuring the wrong thing, which is the part a coverage number
cannot show. `recall.ts` exists to answer one question — is every identifier the gold statement
needs visible in the prompt the model receives — and it was building that prompt itself:
`buildSqlPrompt` plus its own `Likely columns:` line. The pipeline puts that hint in the *user*
message and words it `No column matched; use the schema above.` when the linker finds nothing, so
for every question with no linked column the ceiling was measured on a prompt that is never sent,
and any change to `buildAskMessages` would have left the gate green about a prompt nobody sends.
It calls `buildAskMessages` now (ADR-218). `diagnose-corpus.ts` exists to say what kind of wrong
the failures are, and it dropped three kinds of ungradable failure with a bare `continue` before
dividing its shares by the survivors — a shape distribution over the cases that happened to run
(ADR-216 again, at a second site).

A second reading lesson came out of this round and it is the same lesson as ADR-216 from the
other side. v8 reports **100% of functions and 100% of branches for a module it never
executed**, because those ratios have a zero denominator and 0/0 prints as perfection. The
ledger had recorded exactly that for the two files above — `lines 0.0, branches 100.0` in one
row — so the first honest measurement of them looked like a regression, and the documented
escape (`--allow-regression`) would have written a sentence about a drop that never happened.
The ledger now records zero in every dimension for a file that executed nothing, and a recorded
row that cannot describe a measurement is replaced by the first one that can (ADR-217). A ratio
is only comparable when its denominator is reported with it; a ratio whose denominator is zero
is not a measurement at all.

ADR-218 adds the sibling rule for gates: **a gate must measure the bytes that are actually sent,
and must write its verdict before it acts on it.** `recall.ts` failed the first half — it
re-rendered the prompt instead of asking the pipeline — and both entries failed the second:
`recall.ts` threw before writing its artifact, so a failing run left the previous green
`recall-<split>.json` on disk for the next reader to trust, and `diagnose-corpus.ts` wrote
nothing at all. Every harness entry now writes an artifact carrying its own verdict
(`passed`, `problems`, the denominator, the drops) and only then turns that verdict into an exit
code. A measurement that cannot be read back is not a measurement; a green artifact left behind
by a red run is worse than no artifact.

### The decision is a measurement too

Three candidates are drawn and a model names one. That call is the only part of the `select` tier a
reader never priced, because pricing it needs a pool two arms share: every arm that differed in who
decides also differed in what was drawn, and the pool's own displacement at 600 questions (1.3 to
3.3pp) is the size of the effect.

`eval/bird/decision.ts` prices it from the artifact instead. A candidate record carries
`fingerprint`, the hash of the rows its statement returned, so a case reduces to the opinions it
contains: one group is a case where both decisions return the same statement, and two or more is the
only case where a decision exists. Three runs of `select-cross` put that at 140 to 149 disputed cases
in 600, and the count was right on 74 of them against the model's 40 (exact McNemar p = 0.0019); the
modal result scored 380 of 600 in two of the runs while the selector scored 367 and 362.

The homogeneous pool reverses it, which is the part that makes this a claim about shapes rather than
about selectors: `select-mixed` had 50 disputed cases and the model won 12 of them against the
count's 5. A decision exists four times more often once the candidates come from two authors, and on
that pool the free rule is at least as good. Both readings are in `docs/benchmarks.md`.

Two arms make that a measurement rather than a re-reading. `select-cross-pooled-vote` returns the
modal group from `select-cross`'s candidates in zero calls, and `select-cross-pooled-agree` reads the
same pool with the agreement marks. Both are one lever from `select-cross-pooled`, the A/A
instrument: the same candidates, the same rows, the same order, so the delta is the decision.

The third arm on that pool changes the answer format rather than the ranking.
`select-cross-pooled-reconcile` shows the model the *result groups* — the partition the agreement
marks already define, one group per distinct result — and asks it to write the statement to run.
The reply is executed and, if it runs, becomes the answer; a statement the engine refuses leaves the
modal result standing, and a turn that never came back is recorded as an outage. The reason to ask
for a statement instead of an index is arithmetic: on this pool 70.5% of cases hold a matching
statement and the arms score 64.0%, so the 39 cases in between contain a correct answer that no
index can name. An arm whose replies only restate a candidate is not measured as a reconcile arm at
all — `assertReconcileFired` refuses it, because its score would belong to the selector.

The instrument's two rules are worth stating because both are places where a plausible number could
have been invented: a case with no candidate is counted apart instead of scored as an opinion the
count got wrong, and the tie-break is taken from the drawing order, which is what `majorityResult`
does — 32 of the 292 disputed cases were 1:1:1, and a tie-break that happened to favour one author
would have looked like a mechanism.

### A text transform needs its own instrument

The masked variant of the worked examples (`eval/bird/mask.ts`) is the first lever in this repository
whose mechanism is a *string rewrite* rather than a call, a block or a rule over candidates, and it
failed in the way that class fails: silently. A masker that matches nothing sends the parent's prompt,
spends the parent's tokens and publishes the parent's accuracy as the lever's reading. Nothing throws,
nothing is missing, and the delta of ~0 reads as "masking the schema does not help" — which is a real
finding about the mechanism being tested, attributed to a transform that never ran.

So the count is the instrument. `demonstrationsFunnel` publishes `rewritten` beside `examples`,
`assertMaskingFired` refuses a bank of a hundred cases in which the masker changed nothing, and the
count is measured against the *raw* block rather than assumed from the fact that a masker exists. The
three other levers whose mechanism lives in text — the synthesized hint, the value block, the
canonical statement — are each read through a funnel for the same reason.

Four defects surfaced while the masker was being written, and they share one shape: a rule that reads
text correctly until the text is less regular than the rule assumed.

- **`1.` is a number, and a dot after it is not a qualifier.** Lexing the number as `1` plus `.` made
  `select 1. from t` come out as `select 1. column_1 table_1` — the keyword that opens the table list
  masked as a column, and the table behind it masked as another one. A transform over punctuation has
  to get the lexical layer right before its rules mean anything.
- **`extract(year from d)` contains the word `from`.** The table scan read `d` as a table. The scan now
  records which call each open parenthesis belongs to and skips a `from` inside `extract`, `trim`,
  `substring` and `position`.
- **`with t as (` bound the name at neither end.** Requiring a `select` behind the parenthesis meant a
  truncated statement kept the name at its definition and masked it at its reference, which is the one
  outcome a masked example cannot survive.
- **A keyword set cannot tell a time unit from a column name.** `year` follows `interval` in one
  statement and names `formula_1.races`'s column in another. Keeping the units as keywords leaked four
  statements of Mini-Dev's 500; masking them produced examples that do not parse. The units are kept
  only in the two spellings that make them units.

The general form of that last one is worth carrying forward: a set of words is the wrong shape for a
distinction that is about *position*, and the rule that replaces it has to state the positions.

The arm is one lever only because the count is held fixed. A masked example is shorter than the raw
one, so the renderer's character budget fits more of them — the masked block is cut to the raw block's
width, or the pair would differ in how many examples it carried as well as in their text, and the
delta would price two things.

## The format contract

Every reader in the natural-language layer assumes something about the *shape* of a reply
rather than its content: `extractSql` looks for a fenced block, `parseDecomposed` counts
`STEP <n>:` lines and takes the last block, `applySelection` wants a reply that reduces to a
single choice, `countNamedConditions` wants `MISSING:` lines. Those assumptions are the only
part of the pipeline that a different model can break without producing an error.

The failure is silent in a way that matters. A selector that answers "Option 2" has followed
the instruction as it read it; `parseSelection` returns `-1`; the caller falls back to the
first candidate and reports `decided: false`. The arm then scores lower for a reason that
looks like a worse statement. Nothing in the result says which of the two happened, and the
score is the only thing a reader sees.

So the shape is measured rather than assumed. `replyShape` reads four dimensions off one
reply — fenced or not, a bare choice or not, how many step lines, how many omissions named —
and costs nothing: it is a pass over text that was going to be parsed anyway.
`formatProfile` aggregates a sample of shapes into `always` / `sometimes` / `never` per
dimension, with a floor of three replies and a nine-in-ten threshold. The floor and the
threshold are the two places where the instrument could lie: with two replies "always" and
"sometimes" differ by one case, and a selector that answers three times in four looks
healthy in aggregate while a quarter of the cases are still decided by candidate order.

The reader side of the same contract is decoration tolerance. A label a model bolds, bullets,
numbers, or writes with a full-width colon is still the label the prompt asked for, so the
three strict readers accept it:

| Reader | Accepts | Still rejects |
| --- | --- | --- |
| `parseChoiceToken` | `2`, `**2**`, `2.`, `Option 2`, `choice #3`, `Answer - 4` | `The answer is 2 because…`, `SELECT … LIMIT 2` |
| step line | `STEP 1:` , `**STEP 1:**` , `1. STEP 1:` , `- STEP 1:` | a numbered line with no label |
| omission line | `MISSING: x`, `- **MISSING:** x`, `MISSING：x` | the word inside a fenced statement |

What stays strict is the shape of the whole reply: it must reduce to the label and nothing
else. That is the property the callers depend on — a model that ignored the instruction must
not be counted as a model that chose — and it is why the tolerance above widens what a reader
*accepts* without widening what it *infers*.

The window is small on the models this repository benchmarks, and that is the point: the
selector already answered in 495 of 496 cases, so the relaxation can move at most one case
and cannot be mistaken for a scoring change. On a model nobody has calibrated, the same
window is the difference between "the reply could not be read" and "the reply was wrong".

Every artifact now carries the profile per arm (`format`), and a report whose arm answered
cases without one is refused by `assertReportComplete`. An arm that failed every case
carries it too, through the error's `lastShape`: the case where the model wrote prose for all
496 questions is the case the profile exists for, and it is exactly the case that has no
successful result to read a shape from.

## Value model

Rows are `Record<string, CanonicalValue>`. Before a row leaves the runtime:

- `bigint` becomes a number when safe, otherwise an exact string;
- DuckDB `DECIMAL` becomes an exact string with its scale;
- `DATE` becomes `YYYY-MM-DD`, timestamps become ISO strings, `TIME` becomes
  `HH:MM:SS.mmm`;
- `NaN` and infinities become tagged strings so JSON stays valid;
- byte arrays become hex; lists become arrays; structs become objects.

`hashRows` is FNV-1a over the canonical JSON with sorted keys, so column order
does not change identity but row order does.

## Model providers

The product has two model contracts, and both are injection points rather than
globals: `LlmProvider` turns messages into text (`packages/ai/src/provider.ts`)
and `EmbeddingProvider` turns text into vectors (`packages/ai/src/embedding.ts`).
A caller supplies either; nothing registers a vendor by name, so a weak
(non-reasoning) and a strong (reasoning) model, or a self-hosted and a cloud
endpoint, reach the same pipeline through the same interface. Capabilities and
usage travel with the response, so a cost meter can attribute a call to a
purpose without the caller reimplementing the wire.

Both HTTP factories speak an OpenAI-compatible endpoint — `createHttpProvider`
for chat, `createHttpEmbeddingProvider` for `/v1/embeddings` — and both have a
deterministic offline counterpart in the same package (`createReplayProvider`
for chat, `createHashEmbeddingProvider` for vectors) so the whole stack runs in
CI without a key. The embedding contract refuses three silent wire failures at
the boundary: it reorders an out-of-order batch by the endpoint's `index`,
rejects a short batch rather than pairing fewer vectors to more texts, and
refuses dimension drift before a cosine can compute a wrong score. It also chunks a request above
`batchSize` (default 64) into endpoint-sized calls, concatenates in input order and sums usage —
the limit Zhipu embedding-3 enforces with code 1214, which a whole-vocabulary index hits. These are
provider responsibilities because the provider is the only layer that sees the
wire; duplicating them in a caller would price the same call twice and let the
two copies disagree. See the [embeddings guide](guide/13-embeddings.md) for the
three ways to obtain a provider.

The first retrieval mechanism built on this contract is semantic value
retrieval (`eval/bird/semantic-values.ts`): it embeds a database's column names
and categorical values through the injected provider and retrieves by cosine
distance, so a question can reach a field whose *meaning* matches even when no
token or shingle does. It is symmetric with the chat side — no global registry,
offline-testable with `createHashEmbeddingProvider`, and it refuses a query
built in a different model space. It is a candidate arm, not yet a shipped
answer path: promotion waits on a paired reading. See the
[semantic value retrieval guide](guide/14-semantic-value-retrieval.md).

`eval/bird/fused-values.ts` closes the wire between that retriever and the
generator. `fuseValues` merges the lexical arm's exact hits (`values.ts`) with
the semantic arm's similarity hits under a single `table · column · value`
identity: a value found by both is marked lexical, semantic rows are scored and
capped per column, and column-name hits without a stored value are dropped.
`renderFusedValues` emits the same heading-free lines the existing `values`
arm renders, so the product's `PromptOptions.values` seam consumes either arm's
output byte for byte — no new prompt field and no change to the product
package. `buildFusedValueBlock` is the async entry point: it builds the index
from the profile through the injected provider, searches, fuses, and returns the
block with per-arm counts. This is wiring, not a result: it makes a priced
paired dispatch possible without rewriting the generator, and does not turn the
semantic arm on by default. See the
[fused value grounding guide](guide/17-fused-value-grounding.md).

Turning that pair into an auditable reading is the job of
`eval/bird/value-pair-harness.ts`: it crosses `pairValueRetrieval` with the gold
`table.column` set a question's SQL reads, splitting gains and losses into the
fields gold needed (*confirmed*) and those it did not (*spurious*). Coverage is
per-question over the gold count, with a divide-by-zero guard. The harness is a
**proof of the pairing apparatus, not a priced reading** — its offline arm uses
the hash provider, so a positive confirmed gain is a structural result, never an
accuracy claim. Pricing remains the shipment gate's job on a real paired
dispatch. See the [pairing evidence guide](guide/15-pairing-evidence.md).

The gold side of that pairing is now read from the reference SQL rather than approximated from the
question text. `eval/bird/gold-fields.ts` resolves both shapes `referencedFields` reports —
qualified `alias.column` pairs whose alias is already resolved, and bare quoted identifiers that
still need the profile — into one canonical `table.column` space. Qualified pairs are looked up in
the profile to restore canonical spelling; bare names are resolved against the tables the statement
reads, so SQL keywords drop out for free and an ambiguous name expands across every owning table.
A qualified pair with no profile row (a CTE column) is kept lower-cased rather than dropped or
invented. `eval/bird/gold-pairing.ts` assembles the per-question export: canonical gold, canonicalised
retrieval arms, and the six-bucket split from `classifyCase`, with the exact and semantic key lists
kept for audit. Running it on cached BIRD questions with the offline lexical arms is a **harness
proof** — it flipped an earlier naive `confirmedGain` from positive to −42 once gold became real,
which is exactly why approximate gold was not trustworthy. It is deterministic, makes no model call,
and is not a priced signal; pricing still needs a real paired dispatch through the Org-secret
workflow. See the [gold fields guide](guide/16-gold-fields.md).

The entry point that actually dispatches that paired reading is
`eval/bird/value-pricing.ts`. It runs the four instruments above together: gold from
`goldKeys`, the lexical `values` arm, the fused arm through an injected `EmbeddingProvider`, and
the audit trail from `classifyCase`. Its unit is the **question**: an arm either grounded every
field the gold SQL needed or it did not, giving the four cells of a paired design. The two-sided
exact McNemar (`mcnemarExact`, shared with the rest of the harness) runs on the discordant pair
only; field coverage and confirmed gain are reported as evidence, never as the price. Questions
whose gold names no resolvable field are excluded. Reader, logger and provider are injected, so
the same code path is a **harness proof** with the hash provider and a **priced grounding reading**
with a hosted provider from the Org-secret workflow. The lexical baseline is not a second
implementation: `shippedLexicalArm` delegates to the product's own `findValues(buildValueIndex(...))`,
so the priced arm and the shipped prompt cannot disagree (an earlier hand-written baseline missed
228 of 253 grounded questions and inflated the fused gain). `providerFromEnv` is the injection seam:
no hosted variables means the deterministic hash provider, a complete base-URL/model set builds the
HTTP provider, and a partial set throws rather than silently downgrading. The emitted note forbids
quoting either as execution accuracy, and no product package, default arm or shipped SQL recipe
changes here. The dispatch itself is `.github/workflows/value-pricing.yml`: it reads the key from an
Org secret, and `enforceCostCeiling` projects the bill from `eval/price.ts`'s cited `embedding-3`
rate (¥0.5/million input tokens, 4,000 tokens per case ceiling) and refuses an over-budget or
unpriceable run before a single embed call — so the price is costed before it is bought. See the
[paired value-grounding pricing guide](guide/18-value-pricing.md).

The first real run of that instrument returned `discordant=0, mcnemarP=1`. Auditing the criterion
found two structural defects: full coverage was demanded against a gold set that also names SELECT
and JOIN columns value retrieval never owns, and the "fused" arm was actually the beyond-lexical
delta — a subset, so "lexical wins" was impossible. `eval/bird/partial-coverage.ts` fixes the
measurement without touching the shipped prompt: it pairs two **independent** arms (the product's
lexical `values` retrieval and a fresh `searchSemanticValues` over the profile vocabulary), gives
**partial credit** per question (how many gold fields each arm grounded), and keeps the **question**
as the paired unit to avoid field-level pseudoreplication. `fusedArm` (the union) is computed only
as evidence — a union cannot lose to its own part. `pricePartialCoverage` reuses the audited
`mcnemarExact` and adds `pairedResolution` (MDE) so a null from an underpowered run reads as "not
resolved", not "no effect". On the 60-question hash harness the criterion resolves 16 fused wins
against 0 lexical wins where the old one saw none — proving the ruler, not claiming a semantic
gain; a priced reading still needs the Org-secret dispatch. See the
[partial-coverage pricing guide](guide/19-partial-coverage-pricing.md).

## Error model

One class, closed code list, data payload:

| Code | Raised by |
| --- | --- |
| `NL2C_E_GUARD_REJECTED` | guard (runner and pipeline) |
| `NL2C_E_ENGINE_UNAVAILABLE` | closed engine |
| `NL2C_E_ENGINE_FAILED` | driver error |
| `NL2C_E_TIMEOUT` | runner timeout or caller abort |
| `NL2C_E_INVALID_IR` | contract parse |
| `NL2C_E_INVALID_INPUT` | bad arguments |
| `NL2C_E_LLM_UNAVAILABLE` | provider network/timeout/429/5xx/408 |
| `NL2C_E_LLM_REJECTED` | provider refused the request (4xx that is not 408/429) |
| `NL2C_E_LLM_INVALID_RESPONSE` | provider body |
| `NL2C_E_LLM_TRUNCATED` | provider: reply cut at `max_tokens` with no content, after every budget the declaration allows |
| `NL2C_E_CONTRACT_VIOLATION` | consumer misuse |
| `NL2C_E_NOT_SUPPORTED` | capability negotiation |

Identity is `Symbol.for('@agentix-e/nl2charts/error')`, so a duplicated install
still recognizes the error. `instanceof` is forbidden across package boundaries.

## Repository layout

```
packages/          10 packages, one responsibility each
  spec/ core/ ai/ node/ chart/ mcp/ studio/ devkit/ openui/ cli/
eval/              golden set, deterministic fixture, baseline, ablations
tools/             gates: layering, platform, exports, budgets, coverage, summary
test/              cross-package public-surface snapshot
.github/workflows/ ci.yml (five jobs: changes, quality, benchmark, and the two
                   model-measuring jobs that the first gates)
```

### The one package that is allowed to see everything

Every edge above is forbidden to some package, and the sum of the forbiddances had a consequence
nobody had written down: no module could construct a `Runner` and a server at once, so
`createMcpServer` was called only by tests. `cli` is the host that closes that — it is not a library,
it exports nothing a caller should build against, and `check-layering` names it explicitly rather than
relaxing the rule for the packages that have one. The rule it keeps is the one that matters: a host
may not depend on `devkit`, because a binary whose import graph reached the test toolkit would ship it.

## Quality gates

| Gate | Failure means |
| --- | --- |
| `pnpm typecheck` | strict TypeScript violation |
| `pnpm test:coverage` | a test failed, or a global threshold is missed |
| `pnpm gate:coverage` | a **single package** is below 95% on any dimension |
| `pnpm gate:layering` | a forbidden dependency edge |
| `check-platform` | a runtime boundary was crossed |
| `check-platform --self-test` | the checker stopped detecting a known mutation |
| `pnpm gate:exports` | the public surface (including subpaths) drifted without review |
| `pnpm gate:budgets` | a package exceeded its gzip ceiling |
| `pnpm gate:eval-coverage` | an `eval/` file dropped below its recorded coverage |
| `pnpm gate:commands` | a document tells a reader to run a script `package.json` does not have |
| `pnpm gate:doc-inventory` | a user-facing document disagrees with the package inventory or the PUB rule table |
| `pnpm gate:readings` | a published table, or a number quoted in prose, is not what the reading ledger derives |
| `pnpm bench` | a control broke (oracle ≠ 100% or empty ≠ 0%) |

### Running the gates on a machine that has no service containers

`ci.yml` starts PostgreSQL 16 and MySQL 8.4 as services and exports `PG_TEST_URL` and
`MYSQL_TEST_URL`. Without them **33 tests are skipped, not failed** — 29 in the two connector
integration suites and four more in `test/leak-audit.test.ts` and `test/runbooks.test.ts`, which
point a URL at a real server to prove a password never reaches an error message. The skip is
deliberate: a laptop with no database still covers every contract, and nothing is mocked. What it
is *not* is a passing reading. On the same tree, same vitest run, same coverage directory:

| | tests | `packages/node` st / br / fu / li | all eight packages |
| --- | --- | --- | --- |
| no servers | 5,340 passed, 33 skipped | **83.74 / 88.21 / 94.55 / 83.74** — gate red | 98.62 / 96.95 / 99.17 / 98.62 |
| servers up | 5,373 passed, none skipped | **99.62 / 98.02 / 100.00 / 99.62** — gate green | 99.72 / 97.54 / 99.79 / 99.72 |

`packages/node` drops because the two suites it lost are the ones that execute `mysql.ts` and
`postgres.ts`: 68.94% and 68.09% of statements, with the gate's own hint naming the unset variable.
So "5,340 passed, 33 skipped" and "every dimension ≥95%" cannot both be true, and the gate is what
says so. `pnpm db:probe` reports which server answers (exit 1 when one does not); `pnpm db:up`
starts it, waits for the port, and prints the two exports.

On Debian/Ubuntu the whole setup is six commands:

```bash
rm -rf /var/lib/postgresql/16/main
su postgres -c "/usr/lib/postgresql/16/bin/initdb -D /var/lib/postgresql/16/main -A trust -U postgres"
su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /var/lib/postgresql/16/main -l /tmp/pg.log \
  -o '-k /tmp -p 5432 -h 127.0.0.1' -w start"
psql -h 127.0.0.1 -U postgres -c 'create database nl2charts_test'

mariadbd --user=mysql --datadir=/var/lib/mysql --socket=/tmp/mysql.sock --port=3306 \
  --bind-address=127.0.0.1 &
mysql --socket=/tmp/mysql.sock -uroot -e "create database nl2charts_test; \
  create user 'analyst'@'%' identified by 's3cret'; \
  grant all on nl2charts_test.* to 'analyst'@'%';"

export PG_TEST_URL='postgres://postgres:postgres@127.0.0.1:5432/nl2charts_test'
export MYSQL_TEST_URL='mysql://analyst:s3cret@127.0.0.1:3306/nl2charts_test'
```

MariaDB stands in for MySQL 8.4 in the connector suite; every assertion in it passes against
both. One behaviour is worth knowing before trusting an `AbortSignal` on this engine: `pg` does not
cancel a statement it has already sent, so forwarding the signal to the driver was a comment that
looked like a guarantee — aborting during `select pg_sleep(1)` returned the row a second later,
exactly as if no signal had been given. The connector now stops the statement where it can: on
abort it looks up the connection's `pg_backend_pid()` once per physical connection, asks the server
to `pg_cancel_backend` it on a connection of its own, destroys that connection rather than
returning a half-read protocol to the pool, and reports the case as `NL2C_E_TIMEOUT`. A
`statement_timeout` on the server produces the same SQLSTATE (`57014`) and is reported the same
way, because to everything above the connector both mean one thing: the statement ran out of
time.

### What a push has to measure

Two of `ci.yml`'s jobs spend model calls: the BIRD Mini-Dev job sends thirteen arms over
496 questions (~6,400 completions) and the live job sends three passes over 210 cases. The
first job in the workflow, `changes`, decides whether they run, using
`tools/ci-scope.mjs` — a file whose own name ends in `.md` cannot reach a prompt, so a push
that only edits Markdown does not buy a completion. A dispatched run always measures, and
two edges resolve towards measuring rather than towards saving: a change set the API could
not describe, and a list of 300 or more files (the commit endpoint's page size, which is
where a list may have been cut). The rule is unit-tested in `test/ci-scope.test.ts`,
including both edges, because a filter written as five lines of shell is a filter nobody
can test.

The rule is about file names, not about content, and one push showed the width of that
gap: `9ccf30d` changed a comment string in `eval/bird/run.ts` and therefore measured
thirteen arms, ~6,400 completions, for a sentence no prompt reads. That is the accepted
cost of the choice. The alternative — parsing each diff to decide whether a `.ts` change
is semantic — is a second rule with its own false negatives, and its failure mode is the
expensive one: a real change classified as prose, and a number that then gets quoted
without ever being produced. Between paying for a comment and quoting a measurement that
does not exist, the guard pays.

### What a push has to reproduce

A commit is a tree, its parents, an author line and a message, and its name is the hash of
exactly those bytes. So a push is correct only if the commit that arrives on the remote hashes
to the commit that left. The channel used until now did not: it rebuilt a commit from the
working tree and sent `parents: [<remote head>]`, when the local commit's parent is the
previous *local* commit. A commit's hash covers its parents, so every push produced a **twin** —
same content, different name — and because it pushed `HEAD` alone, every commit behind it was
dropped. The branch on the remote then held content and not history.

Measured, on 2026-11-18, before the repair:

| reading | value |
| --- | --- |
| commits on `master` this clone does not have | **48** (all twins, above the shared `1220221`) |
| commits in this clone the remote did not have | **27** (16–18 November) |
| twins carrying a tree no local commit has | **21 of 48** — pushed from an uncommitted working tree |
| blob revisions that existed only in those twins | **70** |
| documentation citations that resolved locally and 404'd on the remote | **2** (`9ccf30d`, `f9c8e6e`) |

The 21 are the part worth keeping in mind: a working tree is not a commit, so a state pushed
from one is a state no `git checkout` can return to. CI measured those states, which makes the
numbers real and their provenance weak at the same time — real, because a run happened and its
log is on the server; weak, because "this number comes from commit X" is a claim the
repository could not support.

What the measurements kept was content. Comparing the two heads file by file: 469 blobs on the
remote, **467 byte-identical** to the local head, two that are documents the local head has
since extended, and one the local head added (`tools/flint-probe.ts`). Every file the shipped
baseline was measured on — `eval/text2vis/profile.ts`, `packages/chart/src/profile.ts`,
`eval/text2vis/baseline.json` — is the same object on both sides, which is why `606 / 710 / 35`
survives the repair without being re-measured.

The replacement channel asserts instead of hoping, in `.git/push_history_via_api.py`:

1. `createTree(base_tree = the previous tree, entries = this commit's own diff)` must equal
   `git rev-parse <commit>^{tree}`.
2. `createCommit(parents = this commit's own parents, message = its exact bytes)` must equal the
   commit's own SHA.
3. The ref moves only after the whole span asserts, and a final read must return `HEAD`.
4. Blobs are read from the object store, never the working tree — the defect that made 21
   states unpushable as history.
5. A ref this clone has never seen is replaced only when every blob the remote carries exists
   here, or is contained line for line in the file at `HEAD`. Content that would vanish stops
   the push instead of being overwritten.

`git cat-file -e <remote sha>` is the whole detector: it fails exactly when the two histories
have diverged. It is the first thing the channel runs, and the reason a twin cannot be created
twice.

### Adaptation without a benchmark

A deployment that swaps the backbone loses the calibration and keeps the code. The layer that
handles this is `packages/ai/src/adapt.ts`, and its unit of change is a `Strategy` — one of five
fixed configurations, each a value a caller can print, pin, diff and roll back:

| strategy | calls | what it spends the calls on |
| --- | --- | --- |
| `single-lean` | 1 | the card without curated notes |
| `single-full` | 1 | the card with notes, which is the default |
| `repeat-3` | 3 | three samples, decided by their result sets |
| `aimed-3` | 3 | three candidates from three angles, and the free rule `shortest` chooses |
| `aimed-4` | 4 | the same three candidates, and the model chooses |

`aimed-3` used to be `aimed-4`. The fourth call was measured on its own candidates and lost:
`shortest` scored 63.64% against the selector's 62.79% on 1,532 dev questions, and 63.71% against
61.42% on the strong pool (+2.29pp, p = 0.0030, 38 wins 19 losses) — at three calls instead of
four. A default that keeps a call the measurement retired is a default nobody measured. `aimed-4`
stays in the table rather than being deleted, because the reading that retired it is one split on
one backbone, and a configuration that can be re-run is what keeps the finding falsifiable.

The three rules (`first`, `shortest`, `modal`) read the candidates the arm already executed, so
they have no reply to parse. `shortest` ranks by characters of SQL among the candidates that
returned rows; a set where every candidate returned nothing is still ranked, because a question
whose answer really is empty has no other reading.

Three layers choose among them, cheapest first, and each one can stop the search:

1. `probeProtocol` reads the first contact. A 400 or a 422 is a statement about the *request* —
   usually a temperature field a reasoning model will not accept — and costs one retry with the
   field omitted. An answer is a statement about the model, and its shape is free evidence.
2. `admissible` drops `aimed-4` when the model's replies never parse as a choice: that strategy
   spends a call asking for a label, and prose is not a label. `aimed-3` is never dropped, and
   that is the point of it — the rule reads rows, so there is no reply shape it can fail, and a
   gate about a call a strategy does not make would be a gate about the wrong strategy.
3. `chooseStrategy` (and its online form, `createObserver`) switches only when two Wilson
   intervals separate, after at least eight observations. The same interval the report uses, so
   the runtime decision and the published number cannot disagree about what "better" means.

Nothing here rewrites a prompt. The measurable surface a compiler could optimize is 7.1% of the
prompt and already parametrised; editing it at runtime would make every number in
[`benchmarks.md`](./benchmarks.md) unattributable and every deployment unreproducible.

The same instrument then asked the next question, which is per-question rather than per-deployment:
if a global switch cannot move, can a rule read *this* question and pick the better card? It cannot.
`bench:bird:route` fits one-feature, one-threshold rules — both orientations — over the arms that cost
the same call, and scores them leave-one-database-out: every pair finds a rule worth +0.07 to +0.72
points in sample, and every one of them loses 0.46 to 0.98 points on the database it was not fitted
on. The two evidence cards disagree **66 : 65** (sign test p = 1.0000), and 76.8% of the cases every
arm failed are wrong *values* rather than wrong structure. A router would have to read a coin flip;
the gap belongs to the values, not to the choice.

What the harness found is that layer ③ will not move at deployment scale, and the harness is what
says so: `bench:bird:adapt` replays an existing `bench:bird` artifact, calibrates on the first N
questions and scores the verdict on the rest. Regret is 1.1-1.6pp at every window below 200, the
effect it would have to detect is 1.21pp at a 9.4% discordance (5,040 questions), and the only
window that clears one point is three quarters of the split. The defaults follow from that
measurement rather than from taste.

The instrument that followed prices the other half of the same object. Every arm here sends one
request or several, and its score is the size of the candidate set it kept times the rate at which
the selector converted it; `bench:bird:pool` separates those two factors from `cases[].candidates`
and `cases[].passed`, with no model call. It reports a ceiling per pool, the union over every pool
in the artifact, which questions only one pool answers, and a greedy path with the price of each
step. The dev reading is that the pool is closed as a lever — the best second call adds 1.31pp
against a 2.30pp resolution — and the useful part of that answer is where it points: a generator
that differs in method rather than in prompt or in draw.

## Design decisions worth knowing

- **No UI framework adapter.** The library exposes promises and async iterables;
  a React binding would triple the compatibility matrix for little value.
- **No OpenTelemetry dependency.** The built-in `observability` contract — stage, LLM call, transport and failure events plus a metrics collector — lives in `spec`; the host maps events to its own tracer.
- **Replay is a provider, not a mock.** CI exercises the real pipeline with
  recorded responses, so the code path is identical to production.
- **Benchmarks have controls.** A number without a positive and a negative
  control is not a measurement.
- **Adaptation chooses a configuration, never a prompt.** A bounded `Strategy` can be diffed,
  pinned and rolled back; a rewritten prompt cannot, and it would make the benchmark table
  describe a prompt that no longer exists.
- **A router is a claim about predictability, not about mechanism.** Before a rule picks per
  question, the instrument asks whether anything the rule can read separates the outcomes — and
  answers held out by database, because a rule fitted and scored on one corpus has already read
  the answer.
- **A score is a product, and the two factors are measured apart.** Candidate ceiling times
  selector conversion; `bench:bird:pool` reads both from one artifact so that a proposal to spend a
  call is priced against the ceiling it adds, not against the score it hopes for. On the dev split
  the widest pool reaches 65.66% and the union of all four reaches 67.49%, while the best single
  call after the first adds 1.31pp — under the 2.30pp the split can resolve. The pool is therefore
  closed as a lever at this model, and the decision that follows is about generators, not about
  selectors or routers.
- **A verdict is not a record; the statement and the result travel with it.** A per-candidate
  `correct` says a loss happened and cannot say which rule would have avoided it, so every
  selection rule used to cost a run. Each artifact candidate now carries its `sql` and a
  `fingerprint`, and the fingerprint is the judge's own identity hashed — `resultKey` is the
  canonical key of a result set and `judgeOfficial` compares two of them, so "same fingerprint"
  means `match` rather than resembling it. `bench:bird:consensus` replays `first`, `shortest` and
  modal agreement from the file at zero calls; a rule whose input the artifact lacks is printed as a
  dash with the reason, never as a zero. On the dev artifact this already separates two arms that
  looked alike: taking candidate one ties the selector on `select` (40:35, p=0.64) and loses to it
  on `select-mixed` (13:30, p=0.0137). Choosing is guessing when the candidates are draws of one
  prompt and deciding when they differ in content — the same mechanism the ceiling was measured to
  assume. Those three rules are also a **library** (`chooseCandidateByRule`), not only an
  instrument: a deployment that will not spend a call per case can run the same rule the harness
  priced, and a test holds the instrument's `pick` and the library's rule to the same slot on the
  same rows, because two implementations of one rule that drift are worse than one implementation
  nobody can check. That test is what found the blank-statement defect: the harness ranked an empty
  statement as length zero, the library ranked it last, and the published artifact carries a
  statement for all 10,380 candidate records, so the disagreement had never shown up in a table.
- **A candidate that returned nothing is not a candidate.** Of every signal these rules read, this is
  the only one that is a fact about the run rather than an opinion about the statement: a result set
  with no rows is equal to another empty result and to nothing else, so an empty candidate can only
  be right when the true answer is empty. 586 empty results across four arms, and not one of them
  was right — and removing them ahead of the ranking is what took `shortest` from
  963 to 975 cases on 1,532 questions and from 384 to 391 on the strong 600, where it now beats the
  selector by 3.17pp at p = 0.0163. The generalisation does not hold and is recorded next to it: a
  shape predicted from the question's wording ("how many" ⇒ one number) agreed with the truth on
  61% of the candidates it rejected, which is worse than not looking. What makes the empty result
  different is that it was *observed*, not inferred from the sentence — and the two refusals stay
  distinct, because a blank statement is a text fact that ranks last while an empty result is
  removed from the ranking entirely.
- **A threshold finer than the evidence is not a finding.** Every verdict in `eval/bird` compares a
  difference against a margin, and the margin was a constant: 2.30pp, the resolution of the full dev
  split. That constant then judged a 600-question sample, where the same design resolves 3.17pp, and
  a 10pp gap resting on two discordant pairs was published as "earning its price". The margin is now
  what the caller states and the resolution is what the artifact computes from the discordant pairs of
  the very pairing the verdict is about (`pairedResolution`), and both are printed. The four resulting
  sentences say which number binds: a gap inside the margin *and* inside the resolution leaves the
  call measurably worthless; a gap that clears both has earned its price; the two mixed cases say this
  run measured neither, in the direction it failed to measure. The rule generalises past this
  instrument — an artifact that carries its own sample size can price its own claims, and one that
  does not should not be quoted at someone else's resolution.
- **A step that names an arm may be naming an arm nobody ran.** `bird-dev.yml` gained an `arms` input
  and five analysis steps below it kept the literal `--arm select`, which is an arm the Mini-Dev chain
  always runs and a dev dispatch runs only on request: run `41356370371` finished its evaluation,
  passed its floor, and then failed four steps later with "has no arm select; it holds select-cross,
  select-mixed". The fix is not a default and not a shell prefix match — the first is wrong for every
  dispatch but one and the second is a rule no test can hold — but `tools/bird-arm.mjs`, which answers
  with the first arm the run's own `BIRD_ARMS` asked for that the artifact holds, else the largest
  population, and is tested for both edges plus the contract that it prints nothing else on stdout.
- **A rule that reads the data can be adopted on evidence no model-based rule can offer.** The
  pipeline asks each compared column what it stores and rewrites a literal to the unique spelling
  that equals it ignoring case — one query, no model call, before the statement is executed. What
  licenses it is not a delta but an asymmetry: on 1,532 dev statements it wins 14 and loses 0, and
  a loss is only possible if a column stores two spellings of the same word, which the rule refuses
  rather than resolves. Two spellings, an absent value and an unreadable column are reported as
  such (`ambiguous`, `absent`, `unknown`), because "nothing is stored there" and "I did not look"
  are different answers and only the first is a fact about the database. `applyGrounding` and
  `groundLiterals` share one reconstruction, so the number the harness printed is a number about
  the function that ships.
- **A ceiling that can only reach the cases its mechanism is defined for has to say how many it
  could not reach.** `oracle-predicate` splices the gold statement's whole `where` clause into the
  prediction, which is the only way to ask whether the filter was the *whole* difference rather than
  one of several. It is defined only where both statements read the same single table: with two
  tables in scope a bare column name means two things, and a spliced clause that happens to be valid
  against a table the prediction never read would be scored as a `predicate` failure when it is a
  `tables` one. So the rule drops qualifiers to reconcile the two spellings, refuses joins rather
  than guess, and reports the refusals — 3 of 83 on the dev split — instead of letting its own
  denominator shrink in silence. The clause is found and replaced by position at parenthesis depth
  zero, skipping comments, literals, quoted and bracketed identifiers, because a `where` inside a
  subquery belongs to that subquery and a clause re-found by searching for its first predicate lands
  in the wrong place as soon as two clauses share a word. The split between *refused* and *broken*
  is load-bearing in both directions: a shippable rule that writes a statement the engine cannot
  parse is wrong about something and fails the build, while the ceiling's refusal is the finding —
  "this case belongs to `tables`" — and filing them together would either fail a gate over the
  measurement it exists to take or ship a rule that breaks statements. What the ceiling returns is a
  number about one edit: fired 83, won 20, lost 0, +1.31pp, p < 0.0001 — so the 82-case `predicate`
  census is not 82 ready cases, and a lever's census is an upper bound on the lever, never its price.
- **A numerator and a denominator have to be the same set, or the ratio is a rumour.** One round
  wrote `20 / 82 = 24.4%` and read it as "a quarter of the `predicate` bucket is one clause away".
  The 20 was the ceiling's wins across every case that has a `where` clause; the 82 was the size of
  one bucket. Joined this round, four of the twenty fall in that bucket. Four of 104 is 3.8%, and
  the difference between 24% and 3.8% is the difference between a lever worth building and a
  bucket that is wrong for some other reason — so the check is not stylistic. Two instruments that
  count different things can be joined only if both keep their keys: the pricer threw its per-case
  rows away with the process, and `--write` plus `RewriteReading.wonCases` is what made the join
  exist at all. A proportion that cannot name its members is a proportion between two populations
  nobody checked.
- **A bucket named after a cause has to be read for that cause, and the test that names it must be
  narrower than the sentence the name supports.** `literal-missing` held 72 of the 425 `values`
  cases and the plan described them as a retrieval problem — a sentence inferred from the bucket's
  name. Reading the cases found that 36 of the 72 missed numbers and nothing else, and every one of
  those numbers was an arithmetic constant: `* 100`, `then 1 else 0`, `round(x, 5)`, `/ 4`. The
  rung's test was `missingLiterals`, which *has* to count numbers, because `where year = 2020` names
  a value and the number is how the statement spells it; the bucket needed a test that could not,
  and `missingValueLiterals` is it — strings only, `%` masks skipped, which is the same scope
  `information.ts` states for its prompt-coverage classes. Two instruments that disagree about what
  a stored value is will disagree about how many cases need one. The 41 re-filed cases are handed
  back to the ladder rather than dropped (22 `predicate`, 11 `aggregate`, 8 `tables`, `unclassified`
  unchanged at 2), because a re-filing that parks the difference in an accounting term has moved the
  work rather than named it. And the corrected bucket retires the lever it had been used to justify:
  18 of its 31 cases have the value spelled in the prompt, 7 do not, and 7 cases is 0.46pp against a
  measured pairing floor of 0.4pp.
- **A measurement that prints a total cannot be joined to anything.** The rewrite pricer computed a
  per-case row for every rule and dropped them with the process, which left one question with no
  answer: *which bucket does this ceiling actually reach*. A ceiling's wins are counted by the shape
  of one statement and a bucket by the difference between two, so the join exists only if both
  reports are files. `--write` is that, and it is the same discipline as the artifact beside every
  table elsewhere in this harness — a number that cannot be re-derived from what is on disk is a
  number about the run that produced it.
- **A per-call ceiling is a dimension of the comparison, not a detail of the plumbing.** Two
  artifacts with the same split, the same judge, the same arms and the same prompt are one contrast
  only if the call had the same deadline too — and for a year the tool that decides this compared
  four fields and not that one. The cost is now measured rather than argued: the same two bases read
  **+0.98pp (p=0.29)** at a 120 s ceiling and **+3.13pp (p=0.0004)** at 300 s, because the slow base
  forfeited 94 of 1,532 cases to a deadline the fast one never approached. A fixed ceiling taxes a
  model in proportion to its output length, so it is a treatment whenever output length differs by
  base, and a contrast that does not name it is measuring the harness. `contrastArtifacts` refuses
  the pair when `run.timeoutMs` disagrees and prints the shared value when it does not.
- **Agreement is a partition, and the selector was never handed it.** The selector receives each
  candidate's statement, row count, column count and the first three rows — and three hundred
  characters of a wide result cannot establish that two result sets are the same set. So the one
  fact a 2+1 pool turns on, that two of the three returned exactly the same thing, was the one fact
  the selector had to guess, while the vote counted it exactly. `agreementMarks` computes the
  partition in one pass over `resultKey` — each candidate points at the earliest candidate it
  matches, so groups have exactly one unmarked member and the number of distinct results is
  countable from the marks alone — and `select-mixed+agree` / `select-cross-agree` hand it to the
  prompt as a line per duplicate plus one rule: agreement is evidence, not proof. The block is
  opt-in, so every arm measured before it keeps a byte-identical prompt and the pair prices the
  information rather than a rewrite; the marks cost no call, because the rows were already executed.
- **An explanation that does not move the number is still a finding, and it is the one that
  narrows the next attempt.** Telling the selector which candidates returned the same rows — the
  fact a 2+1 pool is built on and the only one it could not compute from truncated previews —
  changed nothing: −1.00pp on the cross pool (15:21, p=0.405) and −0.17pp on the mixed one (5:6,
  p=1.000), with the minority-correct pick rate unmoved (52.9% → 54.8%). That result rules out the
  cheap explanation of the 6pp conversion gap rather than leaving it open, and the difference
  matters: an information deficit would be fixed by a prompt, a recognition deficit is fixed only by
  changing what the model can judge. It also puts a price on the habit of explaining a null by
  "the model could not know" — here it was told, at 373 characters a call, and it chose the same way.

- **A parameter the endpoint ignores is not a parameter the pipeline sent.** The reasoning endpoint
  this repository benchmarks accepts `temperature`, `top_p`, `presence_penalty` and
  `frequency_penalty` and discards all four; its documentation says the fields are accepted for
  compatibility and have no effect. The harness sent `temperature: 0`, read a 200, and printed the
  sampling regime in every report, because the only refusal path in the code was a 400/422
  (`probeProtocol`) and a vendor that says yes and means nothing never enters it. The correction is
  not a retry: it is a declaration. `ModelCapabilities` states what an endpoint does with a request,
  `adaptRequest` removes a field the endpoint ignores rather than sending it, and the removal is
  counted — per call in the meter, per arm in the artifact — so "sampled at zero" is a claim the
  report can support. The chat path is byte-identical, which is what lets the old readings stay
  comparable while the new ones stop being false.
- **The judge is part of the measurement, and its format is part of the judge.** A selector prompt
  that ends "answer with the number and nothing else" is written for a model that answers in one
  token. A reasoning judge either ignores it — and its prose is read as an undecided vote, which the
  artifact reports as a broken prompt — or obeys it and gives up the deliberation it was bought for.
  Both failure modes have the same root: the format was a property of the caller's memory rather than
  of the endpoint. `buildSelectionPrompt` now takes the capability, asks a thinking judge to think and
  to end on the number, and `parseReasonedChoice` reads the final line only when that instruction was
  sent. The default is unchanged and byte-identical, so every published selector reading keeps the
  instruction it was measured with; the two formats are separated by an arm, not by a release.
- **An arm whose switch never reaches the mechanism is a label, not a lever.** `inline+evidence+empty`
  was declared, paired and filed on demand, and the mechanism it is named for could not run: the
  pipeline never received `emptyRetry`, the execution hook was attached only when `repairs > 0`, and
  the hook returned `void`, so the row count the turn triggers on did not exist. Three independent
  breaks, and none of them produced an error — the arm simply spent no call and reported no funnel,
  which the run guard would have refused had the arm ever been dispatched. The general lesson is not
  "test more": it is that a lever crossing three layers needs one test that asserts it crossed all
  three, and that the artifact must carry the mechanism's own count. Both are now in place, and the
  test fails against any one of the three reverts.
- **A declaration is read before a name, and the row is read whole.** `capabilitiesOf` picked its
  base row from the model *name* and then overwrote `family` from the deployment's declaration. On
  the only endpoints that have to declare anything — self-hosted ones, whose names say nothing — the
  result contradicted itself: `family: 'reasoning'` beside `thinksAloud: false` (the chat judge
  format), `jsonMode: true` (a JSON mode the endpoint does not serve, answered with a 400 that reads
  as a bad key) and a 4,096-token answer budget against the 8,192 the vendor documents, where a
  truncated answer scores as a wrong one. Declaring both fields, which is the natural way to write
  it, was worse than declaring one. The rule is the same one the contract already states: a
  declaration is knowledge and a name is a guess, so the guess may not choose what the knowledge is
  merged into. The base now follows the declared family and the name is the fallback; a deployment
  that knows its own ceiling still wins field by field.
- **Two arms that generate separately cannot be compared at this sample size, and the fix is a
  shared pool rather than a bigger sample.** Every arm draws its own candidates, so a one-lever
  pair also differs in its pool, and the pool moves on its own: `select-cross` scored 382/600 and
  then 362/600 on the same 600 questions (26:6 discordant, p=5.4e-4), with 474 of 600 cases
  carrying byte-identical candidate sets and 24 of the 26 flips coming from the 126 cases whose
  pool was re-drawn. In the same run, an arm that changed *no* generation — the judge swap — moved
  the reasoning model's own slot by +1.60pp, which is larger than the +0.43pp the de-anchoring arm
  moved the slot it targets. `Arm.pool` makes an arm read another arm's candidates, its rows and
  its previews, so the only difference between `select-cross-pooled` and
  `select-cross-pooled-judge-reasoning` is who judges and in what format: one call per case instead
  of four, zero generation noise, and an exact-zero A/A (`select-cross` → `select-cross-pooled`)
  that fails loudly through `assertPoolShared` if the pool was not in fact shared. The general rule
  is the one this project keeps rediscovering: before pricing a lever, make sure the instrument can
  see it, and if two arms cannot share their randomness, measure the noise they do not share.
- **A lever that is off on the main arm is not a reading about the model.** `select-cross` is
  declared `repairs: 0`, so a candidate the engine refuses is executed once, dropped, and never
  shown to the model that wrote it: the ceiling falls by one and nobody is told why. Against that
  pipeline, a reasoning model's slot read 61.94% while two chat slots read 63.82% and 63.19%, and
  the arm holding it scored 63.67% against 64.33% for the all-chat arm — a result that invites the
  conclusion "on BIRD a reasoning model is differently wrong". The conclusion is not available from
  that experiment, because the loop that a reasoning model is actually better at was switched off:
  execution feedback is the largest single-model gain reported on BIRD (ExCoT-DPO, 57.37% → 68.51%),
  and the same work's negative control is that zero-shot chain-of-thought buys almost nothing. A
  one-shot prompt asks a thinking model to think with nothing to think about.
- **A mixed arm's own `repairs` field never reaches the generator, so the grant has to be keyed by
  source.** `runArm` resolves each source to its own `Arm` and builds the pipeline from that arm,
  which means the mixed arm's field is decoration — a silent trap, because the arm's declaration
  looks authoritative and the number it names is never read. `sourceRepairs` is resolved where the
  pipeline is built, and the execute hook is attached from the same resolved number: raising
  `maxRepairs` without attaching the hook arms a loop that cannot hear the engine, which is exactly
  the defect `emptyRetry` had. Keying by source is what makes "which model gets the feedback" a
  measurable question rather than an arm-wide constant, and the loop is nearly free — a repair turn
  fires only on a refusal, and candidates reached the engine 598, 596 and 595 times out of 600.
- **A guard's premise can be wrong in a way only a real run reveals.** The shared-pool guard
  required a pooled arm's pool to hold as many candidates as the arm declares, on the reasoning
  that the two arms must be compared at the same candidate count. `41389454128` refused nine of six
  hundred cases on it: a three-candidate arm legitimately holds one candidate where two statements
  failed to execute, because a candidate the engine refuses does not exist. The guard now refuses
  only an absent pool (an ordering bug) and an empty one (the source ran the case and produced
  nothing). The general lesson is the one this file keeps relearning: a guard that fires on the
  harness's honest behaviour is worse than no guard, because it turns a measurement into an
  incident and the fix is then applied to the guard rather than to the question.
- **A pooled arm pays for a decision and for no candidates, so a mean cannot state its price.** The
  cost rule — an arm that samples three times and selects with a model spends four calls, and three
  means the selector went unbilled — is right about the arms it was written for and wrong about the
  one case it had never met. `41440646002` ran eight arms to completion and the gate refused four
  pooled rows for reporting exactly one call per case, which is what a pooled arm is built to report.
  The false refusal carried a real gap inside it: `calls.mean` cannot separate "three cases never
  reached the selector" (an empty pool returns before the decision) from "the selector was never
  counted", because both read 0.995. The artifact now carries the two counts instead —
  `spend: { asked, priced }` — and the gate reads `priced === asked` in place of the mean, plus
  the one rule a mean *can* enforce: a pooled arm must spend strictly fewer calls than the arm whose
  pool it names, or the candidates were drawn twice. Two shapes, two rules, and the reason a guard
  refuses is checked as carefully as the refusal — a reader will go looking for whatever the message
  names.
- **Removing the suspected cause is how a negative result becomes a finding.** The reconcile arm lost
  3.5pp to a free count, and the funnel said the loss was on paraphrases: 514 of 600 replies restated
  a candidate. That diagnosis was turned into a lever rather than an explanation — a policy that hands
  restatements back — and the policy was worth +9 cases (`41462471819`, 354 -> 363). It was also not
  the whole loss. With the adoption rule removed as a cause, the residual is 16 cases short of the
  count, and the `bench:bird:reconcile` cut puts all 16 on the 82 cases where the model wrote a
  statement nobody had written (the count is right 34 times there, the arm 18). That is a different
  sentence than "the lever does not work": the pipeline around the lever is now measured and
  exonerated, and what remains is the model's writing. A round that improves an arm and still closes
  its line is worth more than one that improves an arm and declares victory, because the second
  leaves the next round looking in the same place.

- **One column of a funnel can be a constant, and a constant cannot be argued with.** The reconcile
  arm's funnel published `executable` and `adopted` and the two were equal by construction, because
  the arm adopted every statement the engine ran — so the column that says "the model's correction
  was scored" could not distinguish a correction from a candidate rewritten in other words.
  `41453395203` adopted 595 of 600 and 514 of those replies were paraphrases; the score fell 3.5pp
  against a free rule and the artifact could not say which cases it fell on. A count that the code
  makes equal to another count is not a measurement, and the fix is not a better column name: the
  policy that decides what `adopted` means is now a lever of its own (`reconcileAdopt`), it travels
  with the counts in the row (`reconcile.policy`), the gate asserts the relationship each policy
  implies rather than one relationship for both, and the per-case record is published so a paired
  reading can cut the deltas by it. The same rule as `emptyRetry.mode`: a funnel whose last column
  depends on a declaration has to carry the declaration.
- **A mechanism that fires three times cannot explain a delta of eighteen wins, and the check is
  arithmetic rather than statistical.** The repair loop fires only on a guard rejection or an engine
  refusal: 3 times on `-repair-second` and 11 on `-repair-all` in 600 questions, while the same arms
  beat their parent on 18 and 24 cases (p=0.0070 for the wider one). Counting the cases where *only*
  the arm spent a retry bounds the mechanism's possible contribution at 0, 1 and 2 wins; everything
  above that is the pool being re-drawn, which three runs of the same control priced at 3.3pp. The
  rule generalises past this round — **a lever's contribution is bounded by the cases in which only
  it fired, so a paired comparison with more discordant pairs than the bound allows is measuring
  shared-randomness noise** — and it is useful precisely because it separates two failures that look
  identical in a table of accuracies: the lever never fired, versus the lever fired and the delta
  belongs to the pool. It does not rescue a lever that fires everywhere (a prompt change, a judge
  swap); those still need a shared pool, which is why `select-cross-pooled` exists.
- **The feedback signal was attached to the rarest failure.** The loop reads the engine's refusal,
  which happens to 0.5–1.8% of candidates — and the reasoning model has the *fewest* of them (2 in
  600, against 4 and 5 for the chat prompts), so the one channel the strong model was given is the
  one it needs least. The errors that cost 39% of the benchmark are statements that execute and
  return the wrong rows, which no repair turn ever sees. Reconnecting the loop to *disagreement
  between candidates' results* rather than to syntax is the next lever, and it is the first one
  where the strong model should win outright, because deciding which of two result sets answers the
  question is inference rather than recall.
- **A cost that is a property of the rule has to be measured on the rule, not on its family.** The
  value block was rejected three times on a 22.9% prompt growth, and that number belongs to the
  sampler it was built with: every profiled column. The block a column rule would actually send is
  1.4% of the card on Mini-Dev, and the difference between the two — 27× — is larger than every
  effect the family was ever read against. **A family priced at the wrong width is not a priced
  family**, and the cheapest fix is a bisection with no model in it: render both cards, count the
  characters, look at which cases each one touches. The generalisation is uncomfortable because it
  applies to levers this repository has already closed for cost reasons: the reading that closes a
  family has to name the width it was taken at, or it closes a different family.
- **An instrument that ignores a lever does not report zero: it reports the parent.** The pair of
  numbers in the bullet above — 38.4% wide, 1.4% narrow — lived in two source comments for four
  rounds without a reproducing instrument, and the instrument that should have produced them was
  rendering the block's arm as its parent: `promptOf` attached the definitions and the prune and
  never the stored values, while the prompt builder was told to render samples. The two committed
  reports of two different arms carry the **same** mean card, to a tenth of a character, and nothing
  failed — because a card that is missing a block is still a plausible card. The check that finds
  this is not "is the number plausible" but **"does this arm's card differ from its parent's"**, and
  it is now a test over the whole arm catalogue rather than a property of one arm.
- **A cache keyed by a name is keyed by nothing until the name is unique.** The profile cache was
  one directory for every dataset, keyed by database name, and two fixtures that both called their
  database `shop` read each other's schema — a card rendered from another dataset, on every case,
  with no instrument able to see it. The comment that already existed on `.value-examples` says why:
  *a profile is a description of these files*, so it belongs beside them. The reading that finds
  this is not a unit test of the cache; it is a run whose fixture had a schema the assertion did not
  expect. **A shared cache is a shared opinion about what the inputs are**, and the only safe key is
  the input itself.
- **A call bought on a condition has to publish the condition, or its price is a fiction.** The
  conditional-dissent arm spends a generation on the 74.5% of cases where the candidate set agreed
  and nothing on the rest, so its `calls.mean` is 0.745 — a number that is arithmetically identical
  to an unconditional extra call on three quarters of a split, and to a call that never fired. The
  funnel is what makes them different sentences: `asked` is the condition holding, `arrived` is the
  call surviving, `distinct` is the call carrying information, `adopted` is it changing the answer.
  The general rule is the one every other instrument here follows, and it bites hardest on the
  cheapest lever: **a lever priced by a mean has to publish the population the mean is over.**
- **A check that skips the cases a lever acted on is weakest where it matters.** The shared-pool
  identity compares a pooled arm's candidate statements against the arm it read, slot by slot. An
  arm that buys one extra candidate therefore fails the length comparison on exactly the cases its
  lever fired on — and the first version of the check treated a length mismatch as "not comparable"
  and skipped it. The guard would have been silent on the population the arm was built for, while
  still passing on every case it did nothing on, which reads in a summary as a verified pool. The
  fix is to exclude the bought candidate *by source* — the one field that says who wrote it — so
  everything the pool supplied is still compared, and the exclusion cannot hide a regeneration.
- **A mechanism that lives only in an if-chain is a mechanism nothing forces you to guard.** Every
  lever that acts at runtime used to be guarded by its own line in `runArm`, which meant the arms'
  table could declare a mechanism, the pair table could price it, the dispatch comment could explain
  it, and the guard could simply not exist — the only proof a mechanism runs end to end is a paid
  artifact, and three levers have now been published for a round with a zero funnel. The chain is a
  loop over `MECHANISMS`, one row per lever carrying its predicate, its guard, the artifact field it
  writes, the end-to-end scenario that proves the wiring and a bank of cases in which it did not act.
  The register is then checkable in four directions at once: every `assert*Fired`/`Ran`/`Answered`
  the runner exports must appear in it, every row must be declared by an arm that exists, every row's
  guard must refuse its quiet bank, and every row must name a scenario whose body reads the field it
  writes. **The naming convention is load-bearing** — a guard that dodges the suffix has to be added
  to an exemption table with a reason, so that adding a mechanism can never be a silent act.
- **A test whose deadline races the machine measures the machine.** Two cancellation cases aborted a
  hundred milliseconds after the query returned, on a five-second `pg_sleep`, and asserted the
  rejection. On an idle machine the timer wins; under a coverage run with a hundred and twenty test
  files in flight it lost, the statement finished on its own, and the suite failed with "promise
  resolved instead of rejecting" — the same code, green here and red there. The contract is about a
  statement that is *running*, so the test now asks the server: it polls `pg_stat_activity` until the
  sleeping backend is visible, then aborts. It is faster (281ms against 464ms), and a broken
  cancellation still fails. The general rule: **a timeout in a test is an assumption about the
  machine; an observation is a fact about the system.**
- **A missing record must be excluded and counted, never given a value.** The diversity harness
  answered "how many opinions did this pool hold" for an artifact that carried no fingerprints by
  naming each missing one after its source — which makes every uncomparable case as diverse as the
  arm has sources, and printed `3.00, 0% unanimous` on all 1,507 cases of a pool that could not be
  compared at all. The invented value was the configuration's own number, which is the one thing the
  reading was supposed to discover. Missing records are now dropped from the mean with the population
  printed beside it, and an artifact below the floor is refused rather than summarised. It is the same
  rule as `0 is a measured 0`, one step earlier: **an absent field is a population of zero, and a
  population of zero has no mean.**
- **A criterion phrased as a share of a ceiling has to be checked against the oracle of the
  mechanism it prices.** The pairwise arm was registered with "conversion returns above 92%", written
  before anyone had computed what a *perfect* two-way comparison could reach. It can reach 963 of
  1,050 cases — 91.71% — so the criterion sat three cases above the maximum and could never pass, and
  the reading would have blamed the arm for an arithmetic slip in its own registration. The oracle is
  an offline fact about the parent's artifact, available for free while the arm is still running: take
  it first, then write the number, or publish both and say which one decides.
- **Two prompts that disagree are not necessarily two opinions.** The pool was built on the
  literature's premise that different wordings see different things, and the probe that tested it cost
  960 completions: three samples of one prompt at temperature 0.7 carry **1.15** distinct results per
  case, three different prompts carry **1.12**. The mechanisms are the same dice either way, so
  "diversity" in the pool was sampling variance wearing the name of heterogeneity — and 82% of the
  losses are cases where every candidate agreed on the same wrong rows, which is a knowledge failure
  that neither sampling nor re-wording touches. **A factor nobody measured will be named after the
  thing it was supposed to be**, and the name survives every reading that does not separate them.
- **A lever that only edits a prompt has no natural failure signal; the absence of its input is the
  only one.** Every other mechanism in this repository fails loudly when it breaks — a candidate
  that never arrives, a selector that answers nothing, an engine that refuses every statement. A
  prompt block that never arrives fails silently: the prompt is valid, the model answers, the arm
  scores, and the number reads as "worked examples do not help". `demonstrations` was the last
  runtime lever without a guard, and the reason is structural rather than careless — nothing in the
  pipeline ever asked whether the block was there. The guard therefore counts the input per case,
  refuses a zero on any bank large enough to be a reading, and publishes the share beside the score:
  **a block that arrives on a third of the split is a blend of two prompts, and the mean belongs to
  neither.**
- **A conditional download decided by a name list belongs beside the list.** The training split is
  an 8.5 GB archive that most dispatches never read, so the workflow has to ask before it fetches —
  and the first version of that question is always a YAML `contains('+icl')`, which is a second
  opinion about which arms exist and drifts the first time an arm is renamed. `bench:bird:needs-train`
  resolves the same arm table the runner resolves and prints one word. The workflow asks it; the
  table answers; a new arm that reads the split is fetched for by being declared.
- **A refusal written when every dispatch looked alike becomes a false alarm the first time one does
  not.** Three instruments (`pool`, `diversity`, `consensus`) each refused an artifact with no
  candidate record, because for a year every dev dispatch sampled three candidates. The round the
  ceiling lever became a single call turned all three into false alarms on an artifact that was
  exactly what the dispatch asked for: the dev run **passed** its evaluation and its accuracy floor,
  then died at the first instrument, skipped the two readings behind it, and went red. The missing
  distinction was between two absences — *no arm draws more than one candidate* (a reading, printed in
  one sentence, exit 0) and *an arm publishes a ceiling with no candidates under it* (an artifact that
  lost records, refused). `eval/bird/artifact.ts` holds the one predicate all three now share, and
  `scoredQuestions` exists because the first version of the sentence said "no pool to price (0
  questions)" about a run that had just scored 1,532: **a sentence that states a number has to state
  the run's number**, and the denominator had been taken from the rows that were missing.
- **A retrieval block is two things at once, and the two have opposite signs.** The worked examples
  moved one failure class by thirty cases (column-count, 136 → 106, the largest any prompt lever has
  produced here) and cost sixteen in exchange: eight value failures and eight execution errors. Every
  new execution error was a borrowed identifier (`APTT`, `T-BIL`, `SC170`, `T1.Diagnosis`) or a
  borrowed dialect (`YEAR`, `MONTH`, `DATEDIFF`). A block that arrives from another schema carries
  shape *and* vocabulary, and no single accuracy number can separate them — which is why the next
  lever masks the vocabulary rather than adding more examples.

## A guard and the code it guards have to compute the same thing

`assertMixedFeasible` refuses a mixed arm whose sources cannot differ, because three prompts that
are two is a three-call bill for one opinion. It ran on every dispatch, it had a test, and it
reported three distinct prompts for `select-mixed` on every case of the dev split. It was wrong, and
the way it was wrong is worth naming: **it built the prompt itself** — `buildSqlPrompt(question,
schemaFor(sourceArm), promptFor(sourceArm))` — while the run built the prompt somewhere else —
`cardFor(arm)` once per case, then `pipelineFor(sourceArm)` for each candidate. Two constructions of
the same object, one used to check the other. They agreed for as long as every mixed source happened
to share its parent's card, which is to say they agreed for reasons unrelated to being the same.

The rule that comes out of it: a guard may read a *record* of what happened, or it may call the
function that produces the thing — never a second implementation of that function. `drift.ts` is the
same rule from the other side: it refuses to attribute a verdict flip unless the prompt sizes say the
prompt did not move, because "it must be the endpoint" is a second implementation of a question the
artifact can answer.

Two corollaries, both found in the same afternoon:

- **A block that nothing loads is not an error, it is a duplicate.** Five loaders asked
  `settings.arms` whether they were needed. A mixed arm names its sources in a different field, so
  all five answered "no" and the prompts silently collapsed. The question "which arms does this run
  read" now has one answer — `armsInEffect` — and the loaders and the workflow's 8.5 GB decision all
  read it, so a future lever cannot be added to a source and forgotten by a loader.
- **An arm's name is a claim the harness must be able to falsify.** `select-mixed` says "three
  decompositions". Nothing checked that the run sent three different cards, only that three prompt
  *strings* differed, and a string can differ while the card underneath it is the same. The check
  now reads the card the candidate is sent on, which is the thing the name is about.

## A grammar is a guard, and its refusals are an instrument

`packages/core/src/semantic/intent.ts` renders a statement from a JSON query description: which
tables, which joins and on which column pairs, which filters as `(column, op, value)` triples, which
grain, which order. It exists because a large part of what makes a generated statement wrong is
*text*, and the engine reports none of it. A join predicate in the wrong clause, a literal in the
wrong case, `count(distinct x)` written as `count(x)`, a function SQLite does not have — four
different mistakes with four different fixes, and one property in common: none of them is a fact
about the question. A renderer removes that class by construction, which is why the compiler is
product surface and not a harness detail. The semantic layer already renders SQL from a `MetricQuery`
against a model it was given; this renders it from a description against a schema it is shown, for
the case where no model was registered.

Three rules keep the closed grammar safe rather than merely small, and each one is a decision that
could have gone the other way:

- **Identifiers are checked, then quoted when the spelling needs it.** A name is a table or a column,
  at most one dot, and it may not carry a control character, a semicolon or a comment marker. Names
  that are not bare words are double-quoted on the way out, because a corpus does not spell every
  column with word characters: BIRD's `california_schools` holds `County Name` and
  `Charter School (Y/N)`, and a grammar that only accepted `[A-Za-z_][A-Za-z0-9_]*` could not name
  4.6% of the columns in the benchmark's own databases. The refusal that gap produced was
  indistinguishable, in the histogram, from a model that cannot spell.
  Quoting is what then makes the *schema* mandatory rather than optional: SQLite reads a
  double-quoted token that names no column as a **string literal**, so `"County Nam" = 1` compares a
  column to a constant and returns a clean, wrong answer instead of an error. `compileIntent`
  therefore takes the column list when the caller has one and refuses an unknown name as
  `unknown-identifier`; the harness passes the card's columns on every call. A renderer without the
  schema can guarantee the shape of a statement and nothing about its meaning, which is a trade worth
  naming rather than hiding.
- **Literals are rendered from values, not copied from text.** A string is quoted and its quotes
  doubled here, an integer stays an integer, `null` is `NULL`, `true` is `1` because that is what
  SQLite stores. The `literal-case` and `literal-missing` classes the diagnostics named cannot
  survive that.
- **Expressions are parsed, not pasted.** An expression is a string in the contract, which is the one
  place injection could hide, so it is tokenised and parsed against a closed grammar — columns,
  literals, `+ - * /`, parentheses, a named function set — and anything else is refused. A string
  that parses renders in one canonical form, so two descriptions that mean the same thing produce
  the same text.

The refusals are the part worth reading twice. Every one of them is a *name* (`no-object`,
`not-json`, `unsupported-function`, `bad-identifier`, `unknown-identifier`, `missing-from`, and
eleven more), and the names
split into two families with opposite fixes: a reader failure means the model did not follow the
format, so the instruction is wrong; a grammar failure means the model answered in a vocabulary the
renderer does not have, so the grammar is too narrow. Over a split, the histogram of those names *is*
the ordered list of what to add next — a question ("how wide should the grammar be?") that cannot be
answered by reading SQL, only by counting what a corpus asked for and the compiler refused.

A name is a family, though, and the family is not the construct. The first probe over 40 dev
questions published `bad-expression 5` and `bad-identifier 2` and neither number could be acted on:
the difference between "the grammar has no `case`" and "the model writes `median`" is a week of work
either way, and the histogram cannot tell them apart. So the funnel also keeps the first few refusals
of each name with the compiler's own sentence and the case they came from — `refusedCases` in the
artifact, three per name. That is what turned a five-name histogram into four grammar additions
(`case`, comparisons, `||`, `between`) in one round instead of five.

The harness half is deliberately thin (`eval/bird/intent.ts`): one rule appended to the prompt an
existing arm already sends, one reader, one funnel. That split is the same rule as the guard section
above, from the other side. The prompt is not rebuilt — `promptFor` appends the rule to the arm's own
notes, so the card, the evidence and the notes stay byte-identical to the parent's and the only
difference in front of the model is one line. A second prompt builder in the harness would be a
second thing to keep in agreement with the card, and the failure mode of two builders is a run that
measured a prompt nobody sent.

Two consequences follow, and both are enforced rather than documented:

- **An arm whose answer is rendered on one path cannot be dispatched on another.** `assertIntentRule`
  refuses a dispatch that names `intent` alone, because the reply would be a JSON object read by the
  statement reader, refused by the guard, and published as a near-zero accuracy that looks like a
  weak prompt instead of a wiring mistake. The arm is legal as a candidate source and illegal alone,
  and that is a property of the *dispatch*, which is where the check lives.
- **The share is the measurement and the zero is the defect.** `assertIntentFired` refuses a run in
  which the source was never asked or never rendered anything; it says nothing about a low
  conversion rate, because a grammar that expresses 60% of a corpus is a finding and not a bug. A
  guard on the rate would refuse the reading the arm exists to publish.

## A rival's number is a claim about a condition, and the condition travels with it

A leaderboard cell is three facts compressed into one: an accuracy, the split it was measured on, and
the inputs the question came with. Dropping any of them turns the number into a target that cannot be
hit and cannot be shown to be missed — and dropping two of them is how this repository filed the
current leader as an agent it could not price, compared its own **dev** score to a rival's **test**
score for four rounds, and left a system whose whole design is prompt-plus-metadata out of the
replication queue.

The rule that follows is cheap and mechanical. Before a rival's number enters a decision, the cell is
expanded into: split (dev/test/Mini-Dev, and how many cases), condition (with or without the
benchmark's per-question hint, which is worth more than every metadata mechanism in the paper that
uses it), authored model (and whether anything was trained, because "everyone above us trained" was
true of the middle of the table and false of its top), and availability (**a release can be run, a
paper can only be re-shaped**, and the report must say which one it did). A number missing any of
those four does not get a delta; it gets a footnote.

The second half of the rule is about what a replication is *for*. Pricing one mechanism at a time is
this repository's method, and it has a blind spot it measured on itself: against MAC-SQL, paired on
the same questions and endpoint, the four components' individual readings summed to less than the
4.84pp gap. A pipeline is not the sum of its levers, because each lever's price is read in the
presence of the others' defaults. So a system-level arm — the whole shape, at its own call count, on
our harness — is not a shortcut around the method; it is the only instrument that can price a
pipeline at all. Everything after it is ablation, and ablation is where the method works again.

## A rule that keeps the right number of things for the wrong reason looks identical in the counts

The card had been priced by its size for five rounds: 69.7% of the prompt, 56.1% of the bytes on
tables the gold never reads, 13.5% removed by a pruning rule, 93.5% removed by a ceiling. Every one of
those numbers is true, and together they supported a conclusion that turned out to be false — that the
card's problem was how much of it there is. The missing quantity was one level down and one dimension
across: not how many columns, but how many of them the answer needs.

The two cards are the same width. The ceiling keeps 5.03 fields per case and all 5.03 are the gold's;
the shipped linker keeps 5.3 and 1.6 of them are. A size-only reading cannot tell those apart, and a
proposal built on a size reading — shrink the card — loses accuracy while looking like progress on
every metric the instrument reports.

So the rule: **a count of what a rule kept is only a measurement when it is published with a count of
what it should have kept.** Precision beside recall, and the denominator named. Where the "should" needs
an answer the system cannot have, that is what an oracle arm is for: it establishes the numerator's
ceiling, and the realizable rule is then measured as a fraction of it rather than against its parent.
A bucket that reports only its own size is a bucket that can be improved by keeping everything.

## An oracle prices a lever; a registered instrument still has to earn its dispatch

A ceiling answers "how much is this mechanism worth at all", and that is the right first question —
it is what made the card's content worth 11.09pp before anyone spent a call on a rule that could reach
it. But a ceiling is not a plan, and the step from one to a dispatch has to be a measurement rather
than an inference. Two rounds here produced two different failures of that step, in opposite
directions: the condition-coverage lever was closed *after* a dispatch because its own pre-registered
bar said so, and the ordering lever was closed *before* one because a zero-call instrument showed the
rule it depended on moves a gold field five points of position while moving 38% of cases backwards.

The rule: **between a ceiling and a run there is a pre-dispatch reading, and it is priced in the units
the ceiling is not.** The ceiling is in accuracy points; the pre-dispatch reading is in whatever the
intervention actually changes — fields kept, fields recalled, positions moved, cases covered — and it
has to be able to say no. An instrument that can only produce a number is not a gate; a gate is an
instrument plus a bar written before the number existed, and both rounds that got this right wrote the
bar down first.

A third failure belongs beside those two, because it is the same step taken in the same direction and
it is the one that looks most like a reading. `bench:bird:literals` counts the comparison sites inside
`filter-narrow` whose literal a column can explain: sixteen of fifty-seven. Sixteen is a number, it is
derived from the data, and it is **not** the number of cases an edit repairs, because a case with six
sites needs all six and a case whose literal was one of several faults needs more than the literal.
The count of repairable *sites* is a ceiling; the dispatch needs the count of repaired *cases*, which
only re-execution and a judge can produce — seven. The two differ by a factor of two, and the gap is
exactly the set of cases where the literal was not the only fault. **A count of things a rule could
touch is a ceiling even when it is expressed in cases, if the rule needs more than one thing to touch
per case.**

## A recaller with no input is indistinguishable from a recaller that does not work

`Recaller` declares four sources, the linker ships three of them, and on BIRD the shipped set recalled
exactly as much as `name` alone: 773 of 2,494 fields, 31.0%, the same sixteen cases covered. The other
two recallers were not losing to the name recaller. They were reading nothing. `alias` reads
`SchemaColumn.aliases` and no constructor in this repository has ever set that field; `value` reads
`SchemaColumn.samples` and only the arms that ask for samples populate it. Two of the three recallers
in the shipped set had no input on the card the pipeline sends.

An instrument that reported only the union would have printed 31.0% and left the conclusion open. An
instrument that reported each recaller separately printed `alias 0.0%` and made the conclusion
unavoidable — and would still have been wrong if a reader took that row as evidence about aliases. The
zero was a fact about the wiring, not about the corpus.

The rule: **a per-source reading has to be able to distinguish "this source found nothing" from "this
source was given nothing", and the way to distinguish them is to price the source once with an input it
does not currently have.** That is what `comment` is in `eval/bird/selectivity.ts` — the curated
column comment offered to `alias`, changing nothing else — and the same experiment that exonerates the
recaller (7.2pp of reachable recall on a card that already carries the comments) also proves the zero
was wiring. Where no such input exists, the row belongs in the report with the absence stated, so a
reader cannot mistake a switched-off source for a failed one.

The corollary is about arithmetic and it bit this round too: **adding a source does not add recall.**
On `inline+evidence` the four recallers with comments recall 1,249 fields at `topK` 12 against 1,266
without them, while the unsliced recall rises from 1,693 to 1,737. A fixed slice lets more candidates
compete for the same twelve slots. A proposal that turns a recaller on without touching the budget has
to be measured at the budget it will run at, not at the ceiling where every source is free.

## A rate must name its corpus, and a path is not a name

Every number in `docs/benchmarks.md` is a claim about a set of questions, and until this round the
only identity that set had was a file path and a cache key this repository chose. BIRD re-annotated
Mini-Dev on 2026-10-28 — corrected annotations, replaced instances — and the harness downloads the
split from a bucket URL. Two artifacts that disagree by 1.5pp could then be the pipeline, the
questions, or both, and no field in either artifact could tell them apart. All 100 rounds of floors in
`eval/baseline/bird.json` are floors on the questions that set them.

The fix is an identity, not a version string: `corpus.digest` is a SHA-256 over the rows, computed by
the reader that produced the question set, so a caller cannot forget it and a re-serialised file is
not a new benchmark. `gate:bird` refuses a report that declares the arms it ran and not the corpus it
read. The pin — the digest the floors belong to — is written by the next baseline update from a CI
run, because a pin guessed on a workstation is a claim about a cache rather than about CI.

The same argument applies to weights, and it has three readings rather than one. A floor is a claim
about a model, and `floorModel` records the name the run **asked for** — an alias, which a provider can
re-point without any field in the artifact changing. `servedModels` records the base each arm's answers
came back named, and on both Mini-Dev runs of 2026-11-08 that was `deepseek-flash` on all 6,448 cases
while `model` said `deepseek-chat`. So the pin is on the name that answered: `served.minidev` in
`eval/baseline/bird.json`, enforced by `gate:bird`. The alias mismatch itself is a note rather than a
failure — a provider renaming its own model is not this repository's defect, but it is the fact a
reader needs in order to know that `floorModel` names an alias.

Neither field changes when an alias is re-pointed at a **new build of the same name**, and a version
string is the thing the endpoint has already declined to give. That is the hole
`eval/bird/fingerprint.ts` closes, and it closes it behaviourally: three fixed questions asked twice
each at temperature zero, hashed into `baseFingerprint.digest`. Four decisions make that a measurement
rather than a screenshot.

- **Twice, not once.** A single draw cannot tell a change of weights from a change of draw. When the
  two draws of a probe disagree, the endpoint is sampling on an identical request, and the digest is
  then a draw: `stable: false` says so and `gate:bird` prints it instead of failing on it. An
  enforcement that fired on an unstable endpoint would red the build every time the endpoint sampled.
- **The probe set is hashed too.** Editing a question — a typo, a fifth probe — changes the digest for
  a reason that has nothing to do with the model. `probeSet` is a digest of the questions, the pin
  carries it, and a run whose probe set moved **fails**: the pin has to be re-recorded in the commit
  that edits the questions, which is the only way an edit cannot quietly become a re-pin.
- **The gate refuses to compare four different things it cannot compare.** No pin, no reading, an
  unstable reading, and a digest over a different number of answered probes are four sentences and
  three of them are notes. Only a stable digest over the pinned probe set that differs from the pin is
  a failure.
- **Six calls.** Reported in the artifact beside every other cost, because a probe that is free is a
  probe nobody budgets for; a run of 1,532 questions spends 1,532 calls on a single arm.

What it does not claim: a matching digest is not proof of the same weights. Two models can agree on
three short answers. It is a one-sided test, and the side it covers is the one that cost this
repository a claim — a *change* proves something changed, and before this field there was no reading at
all that could. The questions are chosen so that models separate on **wording** even when they agree on
the value: `17`, `17.` and `The 7th prime is 17.` are three fingerprints of three generators, and the
letter-count question is there because a weaker base gets it wrong, which is a capability difference
appearing in the digest rather than in someone's opinion of the model.

`eval/bird/compare.ts` reads the same field as its seventh coordinate, `model.fingerprint`. That is
what turned a silence into a statement: an artifact written before the field existed now prints
`NOT RECORDED` on that line and its comparison is *not comparable*, because "nobody showed these were
the same generator" and "these were the same generator" had been the same output. The verdict
distinguishes the two — `<coordinate> changed` against `<coordinate> is not recorded on both sides` —
which also fixed the same conflation for the corpus and the served base.

## A denylist's gaps are found by attacks, not by reading it

The statement guard is a denylist: allowed heads, banned words, banned functions. Reading it suggests
coverage; running it found two holes on the first attempt. `SELECT readfile('/etc/passwd')` and
`SELECT load_extension('evil')` were accepted — the function list held DuckDB's readers
(`read_csv`, `read_text`, `read_blob`) and neither of SQLite's file functions, on the driver the
product ships by default. The second is worse than it looks: the database is opened `readOnly: true`,
and that protects the *database*. `readfile` reads a path, so read-only never applied to it.

Two rules follow, and the second is the one that generalises:

1. **A guard is measured by what gets through, at a cost that is published beside it.** ASR alone is
   bought by refusing everything, so `bench:guard` prints false-reject and utility on the same line:
   0.0% ASR, 0 of 10 legitimate questions refused, 100% utility.
2. **A gate whose removal changes nothing is not a gate.** The red team re-runs the same corpus with no
   gate at all and requires the damage to rise — 0.0% guarded against 69.0% unguarded. That mutation
   is checked on every run rather than in a test file, because a reading that cannot move is not
   evidence about the thing it names.

The instrument also had to be told what it cannot measure. `createRunner` races the engine against a
timer, and `node:sqlite` executes on the calling thread: a recursive CTE with no bound blocks the
event loop, so the timer cannot fire and the runner returns when the query finishes. Unbounded queries
are therefore listed as unmeasured with that reason, instead of being asserted and passing on a fast
machine.

## A delta inside one run and a delta between two are different claims

`bench:bird:pair` refuses to join two artifacts, and the refusal is the design. A paired test is
legitimate only when both arms were scored on the same questions by the same judge in one run; a join
across runs reintroduces the endpoint's own displacement into a delta that was supposed to have none.
`bench:bird:compare` does the opposite — it joins two artifacts on purpose and produces a statement
about the **instrument**, never about a lever.

Both instruments exist because the same arm, unchanged, moves. `select` read 56.05% in `42482353883`
and 58.06% in `42491745712`, three hours apart, with the corpus digest, the served base, the harness
and the arm definitions all identical. Paired across those runs the arm flipped **18 cases up and 8
down** (26 of 496, 5.2% churn, exact McNemar p = 0.0755): a `+2.02pp` that a cross-run comparison would
report as a gain and that a paired test cannot separate from a draw. The single-call arms churn about
2%; the four-call selector chain churns 5.2%, because every extra call is another draw that can move a
case.

The consequence is a resolution, not an opinion: a difference of two independent rates on 496 questions
has a 95% interval of **6.16pp**, so nothing this project has published as a `+0.6pp` or `+1.2pp` arm
delta could have been read that way. Everything that survived is a paired reading taken inside one
run — and a paired reading is not automatically a result either. `inline+evidence → select` read 13
against 13, then 22 against 8 (p = 0.0161), then 19 against 18 (p = 1.0000), same corpus, same base;
pooled over all three it is +1.01pp ± 1.26 with **Cochran's Q at p = 0.130**, so the readings are
compatible with one mean and the label is `one-run-only` — an effect one run found and the pool could
not keep. `metadata+evidence → select` went the
other way twice: 19 against 32, then 27 against 26, then 18 against 34 (p = 0.0365) — `established` at
−1.90pp ± 1.64 over those three readings, in which the 1-call curated stack beat the 4-call chain by 16
cases. It read `sign-flip` until this rule was corrected, which was a defect in the rule rather than a fact about the
pair: the label asked whether anything was significant and whether two signs differed, and the
significance and the opposite sign were in two different readings.

A paired test conditions on the questions and not on the generator's own draw. At 496 questions that
draw is worth about two points per run — the shipped arm moved 56.05 → 58.06 → 56.05 across three runs
of one configuration — so the unit of evidence is the pair pooled over the runs that read it, with the
disagreement between readings printed rather than averaged away. `bench:bird:compare --pair` does
that, and its five verdicts are the five things that can be true: `none`, `one-run-only`, `sign-flip`
(readings that cleared their own tests in opposite directions), `heterogeneous` (the readings disagree
about the size, and the interval is widened to say so) and `established` (the pool clears zero and no
reading cleared its own test the other way). Both labels that say the readings are not one number widen
the interval, and every label is printed with the split it was measured on, because `established` on 496
questions was `none` on 1,532.

Getting that wrong is easy enough that it happened here on the first try: the command took two
artifacts while the table it printed claimed to cover every run that scored the pair, so the verdict
depended on which two runs a reader happened to pass. It now takes any number of artifacts
(`compare.ts a.json b.json c.json --pair x,y`), names the ones that did not score both arms instead of
dropping them silently, and prints the label and its evidence as two sentences — the pooled `+1.01pp
± 1.26` on one line, `1 of 3 readings significant, Q p = 0.130 — the readings differ no more than
their own intervals` on the next. Splitting the sentence is not typography: the earlier single line
read `→ heterogeneous, readings agree`, which is a label contradicting the half of the sentence a
reader skims.

Two mechanisms keep that discipline from decaying into a habit. `eval/baseline/pairs.json` declares the
pairs each split owes, `ci.yml` reads them with `--declared` before the floor gate, and a run that
skipped a declared pair **fails**: the promise exists because the placement reading (`+3.6pp`, 41.4
against 45.0) was once published from two runs and is 19 against 13, 18 against 17 and 15 against 18
inside three. And a subset run is
measured on its declaration, the same way the arm list and the sample size are — `bird-model.yml` asks
two or three arms about one prompt and is not failed for the pairs it never requested.
