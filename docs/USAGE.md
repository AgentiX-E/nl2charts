# nl2charts Usage Documentation

> TypeScript toolkit that turns **rows into charts** and **questions into guarded SQL**.
> No model is required at runtime; natural language is an optional package.

---

## Table of Contents

1. [Overview](#1-overview)
2. [Installation](#2-installation)
3. [Your first chart](#3-your-first-chart)
4. [Your first guarded query](#4-your-first-guarded-query)
5. [Natural-language to SQL](#5-natural-language-to-sql)
6. [Candidate selection: DPC and APEX](#6-candidate-selection-dpc-and-apex)
7. [Semantic layer and metrics](#7-semantic-layer-and-metrics)
8. [Connectors](#8-connectors)
9. [Graph queries: SPARQL and Cypher](#9-graph-queries-sparql-and-cypher)
10. [Presenting charts in a host](#10-presenting-charts-in-a-host)
11. [Configuration reference](#11-configuration-reference)
12. [MCP, the server, validation and contract tests](#12-mcp-the-server-validation-and-contract-tests)
13. [Troubleshooting](#13-troubleshooting)
14. [Further reading](#14-further-reading)

---

## 1. Overview

nl2charts is eleven small packages with one rule: **the runtime does not need a model**.
`core` executes SQL behind a lexical guard and returns canonical rows; `chart` profiles
those rows and compiles them to a chart. Only if you want questions answered in natural
language do you install `ai`, and you bring your own provider — nl2charts names no LLM
vendor.

```
Question ──[ai: prompt → SQL]──▶ SQL ──[core: guard → engine]──▶ rows
                                                                  │
                                                    [chart: profile → lint → compile]
                                                                  │
                                                             ECharts / SVG / matplotlib
```

Two failure codes are worth knowing up front: a statement the guard bans is
`NL2C_E_GUARD_REJECTED`, while a reply that was never a statement is a `shape:` failure
on `NL2C_E_ENGINE_FAILED`. They have opposite fixes and are deliberately not one code.

## 2. Installation

Install only what you use. The runtime path needs `spec`, `core` and (for engines) `node`;
`chart` is for rendering; `ai` is opt-in.

```bash
npm install @agentix-e/nl2charts-spec @agentix-e/nl2charts-core @agentix-e/nl2charts-node
npm install @agentix-e/nl2charts-chart          # rendering
npm install @agentix-e/nl2charts-ai             # optional: natural language
npm install @agentix-e/nl2charts-studio @agentix-e/nl2charts-mcp @agentix-e/nl2charts-devkit  # optional tools
```

Node.js 20.19+ is required (Node 22 is what CI runs). The eleven packages share version `1.0.0`
under `@agentix-e`, Apache-2.0, with OIDC provenance; the ten-package 1.0.0 release is on npm and
`@agentix-e/nl2charts-otel` is ready for the next release. `npm install` works directly, and
building from source is in the [installation guide](guide/02-installation.md).

| Package | Use |
|---|---|
| `@agentix-e/nl2charts-spec` | Contract types, JSON Schema, error codes |
| `@agentix-e/nl2charts-core` | Guarded SQL runner, metric compiler (`/semantic`) |
| `@agentix-e/nl2charts-node` | DuckDB / SQLite / PostgreSQL / MySQL engines, file cache |
| `@agentix-e/nl2charts-chart` | Profiling, lint, candidate marks, ECharts/matplotlib compile |
| `@agentix-e/nl2charts-ai` | Prompting, schema linking, repair loop, DPC/APEX cores |
| `@agentix-e/nl2charts-studio` | Model validation |
| `@agentix-e/nl2charts-mcp` | MCP tools over stdio |
| `@agentix-e/nl2charts-cli` | Host binary: MCP server over stdio (`nl2charts mcp --db ...`) |
| `@agentix-e/nl2charts-devkit` | Contract suites and golden cases |
| `@agentix-e/nl2charts-openui` | Optional generative-UI host adapter (see § 10) |
| `@agentix-e/nl2charts-otel` | Optional OpenTelemetry adapter: traces, metrics, logs and host dimensions (see § 11) |

## 3. Your first chart

No model, no database — start with rows.

```ts
import { profileRows, enumerateCandidates, lint, compileToECharts } from '@agentix-e/nl2charts-chart';
import { parseChartIR } from '@agentix-e/nl2charts-spec';
import * as echarts from 'echarts';

const rows = [
  { month: '2026-01-01', revenue: 120 },
  { month: '2026-02-01', revenue: 150 },
];

const profiles = profileRows(rows);
const [best] = enumerateCandidates(profiles);       // { mark: 'line', ... }

const ir = parseChartIR({
  version: '3.0',
  mark: best.mark,
  encoding: {
    x: { field: 'month', type: 'temporal' },
    y: { field: 'revenue', type: 'quantitative', aggregate: 'sum' },
  },
  data: rows,
  title: 'Revenue by month',
  alt: 'Revenue rises from 120 in January to 150 in February.',
});

const issues = lint(ir);                             // 14 rules; errors block rendering
const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 640, height: 400 });
chart.setOption(compileToECharts(ir));
const svg = chart.renderToSVGString();
```

Use `supportOf(ir)` to check drawability per mark with reasons, and `recommendChart(question,
profiles)` to choose a mark from the question with zero model calls. An LLM advisor is
available as an explicit opt-in via `assistedChartIR(..., { advisor })`.

## 4. Your first guarded query

An engine is just an object; `createRunner` wraps it with the read-only guard.

```ts
import { createRunner } from '@agentix-e/nl2charts-core';
import { createSqliteEngine } from '@agentix-e/nl2charts-node';

const engine = await createSqliteEngine({ path: './data.db' });
const runner = createRunner({ engine, maxRows: 10_000, timeoutMs: 5_000 });

const result = await runner.sql('SELECT month, revenue FROM sales ORDER BY month');
// result.columns        — column names
// result.rows           — canonical row objects
// result.rowCount       — rows returned
// result.truncated      — row cap hit
// result.provenance     — trace/span information

await runner.close();
```

The guard inspects the statement **before** the engine sees it. It refuses what it cannot
classify rather than rewriting it, so a statement that is rejected never reaches the
database. Stream large results with `runner.stream(sql)`.

## 5. Natural-language to SQL

`ai` turns a question into guarded SQL through an injected provider. Bring any provider
that implements `LlmProvider` (`complete(request)`), or use the HTTP provider.

```ts
import { createHttpProvider, createPipeline } from '@agentix-e/nl2charts-ai';

const provider = createHttpProvider({
  baseUrl: process.env.LLM_BASE_URL!,      // your endpoint, from the environment
  apiKey: process.env.LLM_API_KEY,          // never hard-coded, never committed
  model: 'your-model',
});

const pipeline = createPipeline({ provider, maxRepairs: 3, topK: 12 });
const answer = await pipeline.ask({
  question: 'How many completed orders were there last month?',
  schema: 'orders(id, status, created_at)',
});
// answer.sql      — the statement
// answer.result   — rows when executed
// answer.repairs  — repair turns used
```

`createPipeline` uses three repair turns: a diagnosis that names the invented identifier
is actionable where a single generic sentence was not. Schema linking, value grounding
and an optional interpretation turn are all provider-agnostic and opt-in. See
[guide 05](guide/05-natural-language.md) and [guide 10](guide/10-evidence.md).

## 6. Candidate selection: DPC and APEX

When several candidates run successfully, choose by agreement with an independent
reference rather than by self-consensus.

```ts
import { normalizeCell, bsF1, rankCandidates, explore } from '@agentix-e/nl2charts-ai';

// DPC: rank executed candidates against a second-paradigm reference result.
const chosen = rankCandidates(referenceRows, candidates.map((c) => ({ sql: c.sql, rows: c.rows })));
const agreement = bsF1(chosenRows, referenceRows).f1;

// APEX: a bounded Hypothesis-Verification loop over your provider and executor.
const trace = await explore({
  question: 'Which status code means completed?',
  provider,
  execute: async (sql) => {
    const r = await runner.sql(sql);
    return { sql, rows: r.rows, text: JSON.stringify(r.rows.slice(0, 3)) };
  },
  maxSteps: 8,
});
```

DPC normalizes values, aligns rows by optimal matching, and scores bipartite-set F1;
APEX runs EXPLORE/REFINE/SQL/CONFIRM with only EXPLORE reaching the executor and a hard
`maxSteps` ceiling. Neither claims an accuracy locally — see
[guide 59](guide/59-dpc-dual-paradigm.md) and [guide 60](guide/60-apex-exploration.md).

## 7. Semantic layer and metrics

Define metrics once and compile them to SQL through a four-stage pipeline
(Plan → Optimize → Lower → Render).

```ts
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';

const { sql } = compileQuery({ metrics: ['revenue'] }, model);
```

Model documents can be checked before deployment with
`validateModel(model)` from `@agentix-e/nl2charts-studio`. See
[guide 06](guide/06-semantic-layer.md) and [guide 08](guide/08-semantic-compiler.md).

## 8. Connectors

`@agentix-e/nl2charts-node` ships real, integration-tested engines:

| Engine | Factory | Notes |
|---|---|---|
| DuckDB | `createDuckDbEngine()` | native, with file cache |
| SQLite | `createSqliteEngine({ path })` | file-backed |
| PostgreSQL | `createPostgresEngine(...)` | integration suite gated on `PG_TEST_URL` |
| MySQL | `createMysqlEngine(...)` | integration suite gated on `MYSQL_TEST_URL` |

`CONNECTORS` / `connectorFor` describe what each engine promises; `redactConnection`
keeps credentials out of logs, and `requiresWrite` flags connectors that can mutate.
See [guide 12](guide/12-connectors.md).

## 9. Graph queries: SPARQL and Cypher

A graph question is answered by the same shape of answer as a SQL question: text, and an
image when the rows are a series or a graph. Nothing new has to be learned to read one.

```ts
import { createCypherEngine, createSparqlEngine, cypherSchemaOf, envelopeOf, ontologySchemaOf } from '@agentix-e/nl2charts-node/graph';
import { createGraphAsk } from '@agentix-e/nl2charts-ai/graph';

const fixture = {
  nodes: [
    { id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154, area: 16410 } },
    { id: 'sh', labels: ['City'], props: { name: 'Shanghai', population: 2487, area: 6340 } },
  ],
  edges: [{ from: 'bj', to: 'sh', type: 'NEAR', props: { km: 1067 } }],
};

const cities = await createCypherEngine(fixture);

const triples = await createSparqlEngine({
  data: ['<http://ex/bj> <http://ex/population> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> .'],
});

const ask = createGraphAsk({
  ports: [
    { name: 'cities', schema: cypherSchemaOf(fixture), cypher: async (q) => envelopeOf(await cities.run(q)) },
    { name: 'rdf', schema: ontologySchemaOf(['http://ex/population']), sparql: async (q) => envelopeOf(await triples.run(q)) },
  ],
  maxRows: 200,
});

const answer = await ask.ask('list city name, population and area');
// { status: 'OK', kind: 'TABLE', text: 'Table of 2 rows and 3 columns: name, population, area.', evidence: {...} }
```

Four things are worth knowing before you deploy this:

1. **The schema is the vocabulary.** Generation reads `GraphSchema` / `OntologySchema` and
   nothing else. A question naming a class or property the schema does not declare is
   refused with `NL2C_E_UNSUPPORTED_QUESTION`; it is never mapped onto the nearest predicate,
   because that turns a question about dragons into a correct-looking count of cities.
2. **The kind comes from the result, not from the plan.** The generator declares an expected
   kind for its own bookkeeping, and the classifier then reads the observed envelope. A plan
   whose declaration disagrees with the observation is a defect in the plan — the golden set
   treats it as a failure rather than a preference.
3. **Nothing is rewritten, and the gate is not optional.** `inspectGraphStatement` runs inside
   `Engine.run`, so no caller has to remember it. It reads tokens, not text: `PREFIX … SELECT`,
   `?s :p ?o ; :q ?r`, `ex:delete` and `?add` are all reads, while `CREATE`, `DETACH DELETE` and
   `INSERT DATA` are refused with `NL2C_E_GUARD_REJECTED` before a driver sees them. `SELECT …;
   SELECT …` is accepted and each statement is checked; `MATCH …; CREATE …` is refused on its
   second. It is a gate, not a sandbox: pair it with a read-only account, a row cap and a timeout.
4. **Servers, not imports, choose the tools.** `ask_sparql` and `ask_cypher` are listed by the
   MCP server only for the languages a registered port actually speaks, so a deployment with
   no Cypher engine does not advertise one.

The engines are embedded references over a fixture: Oxigraph for SPARQL 1.1 and LadybugDB for
Cypher, both loaded with `import()` so neither reaches a browser bundle or a SQL-only install.

> **Cypher engine, round 344.** Kùzu was archived in October 2025 after its company was acquired,
> so it is no longer a dependency of `@agentix-e/nl2charts-node`. The default embedded Cypher engine
> is now **LadybugDB** — the community fork that continued the same code under MIT — through the
> `lbug` package. The adapter did not change: a `CypherDriver` is two constructors and five methods,
> `createCypherEngine({ driver })` takes any module with that shape, and `loadCypherDriver('kuzu')`
> still loads the archived engine by name if the host installs it itself. A store that is not
> embedded at all is a *port* instead: see §9.17.

> **Truncated documents, round 346.** A Turtle file that stops inside its last statement is loaded up
> to the last statement that ended, instead of being refused whole. `createSparqlEngine` takes
> `onTruncated: (cut: TailCut) => void`, and the argument carries how many characters were dropped —
> log it, because "this graph is complete" and "this graph is complete up to character N" are
> different claims about every answer that comes out of it.
>
> The load is retried against up to eight candidate cut points, longest first, because whether a `.`
> ends a statement cannot be decided from the text: this archive's cut falls on one inside an IRI.
> Only the parser can say which prefix is a document, so the loader asks it.
>
> Two cases are not repaired. A document that fails for any reason other than the end of the input is
> a defect in the middle, and cutting it would silently drop everything after the defect. A document
> with no ended statement has no prefix to keep, and loading it as an empty graph would answer every
> question on it with nothing — which reads as an answer. Both keep the parser's own sentence, which
> names the file you handed over.

### 9.1 What the engines execute, measured

The supported subset is a table with a verdict per row, not a sentence. 100 statements run against
the real engines in `packages/node/test/graph-conformance.test.ts`; each one carries what the
pipeline promises for it, and the test fails if a form stops answering or starts answering when it
is supposed to be refused. **No row is a blank**: the five forms an earlier report listed as
unmeasured — `FROM`, `FROM NAMED`, `GRAPH`, `SERVICE`, `WITH` — now have verdicts, because the
fixture carries one quad in a named graph and the engine can therefore be asked.

| Promise | SPARQL (Oxigraph 0.5.13) | Cypher (LadybugDB 0.14.3) |
|---|---|---|
| Answers | 43 forms: `FROM`, `FROM NAMED`, `GRAPH` over a named graph, `PREFIX`/`BASE`, `FILTER` with a comparison, `regex` or `IN`, `OPTIONAL` including a nested one, `UNION`, `MINUS`, `BIND`, `VALUES`, `GROUP BY` with `COUNT`/`SUM`/`AVG`/`GROUP_CONCAT`, `HAVING`, `ORDER BY` with `LIMIT`/`OFFSET`, `DISTINCT`/`REDUCED`, a subquery, property paths (`+`, `*`, `/`, `^`), `EXISTS`/`NOT EXISTS`, `ASK`, `CONSTRUCT`, `DESCRIBE`, `lang`, `str`, an alias expression, a typed literal, `a` | 36 forms: `MATCH` with a label or property map, directed, undirected and variable-length relationships, type alternation, `WHERE` with a comparison, `AND`/`OR`/`NOT`, `STARTS WITH`, `CONTAINS` or `IN`, `DISTINCT`, `ORDER BY` with `SKIP`/`LIMIT`, `count`/`sum`/`avg`/`min`/`max`/`collect`, implicit grouping, `WITH … WHERE`, `UNWIND`, `OPTIONAL MATCH`, `CASE`, `EXISTS { … }`, `labels()`, `label()`, string and arithmetic functions, list index and `size()` |
| Refused at the door | 7 forms: `INSERT DATA`, `DELETE`, `CLEAR`, `WITH … DELETE`, a write behind a `PREFIX`, a write as a second statement, an unclassifiable head | 9 forms: `CREATE`, `MERGE`, `DELETE`, `DETACH DELETE`, `SET`, `REMOVE`, `CALL`, a write as a second statement, `EXPLAIN` |
| Typed engine error | 1 form: `SERVICE` — `NL2C_E_ENGINE_FAILED`, "The service … is not supported"; a federated plan needs an endpoint this in-process store does not have | 3 forms: an unknown property, `type(r)`, `properties(n)` — all `NL2C_E_ENGINE_FAILED`, with the binder's own message |
| Refused as unsupported | — | 1 form: a multi-label node pattern, for the reason below |

Three constructs answer something openCypher does not say. None of them throws, none is empty,
and each is pinned by a test that spells out the observed value, so a future engine that behaves
differently fails the suite instead of quietly changing an answer. Both engines were measured,
because the second one is a fork and a fork is a claim about behaviour that only a run settles:

| Written | openCypher | Kuzu 0.11.3 | LadybugDB 0.14.3 |
|---|---|---|---|
| `substring("Beijing", 0, 3)` | `"Bei"` — counted from 0 | `""` — counted from 1 | `""` — identical |
| `id(c)` | the node's identity | `{ offset, table }` — an internal offset | `{ offset, table }` — identical |
| `RETURN r` (a relationship) | the relationship | `{ _src, _dst, _label, _id, … }` — the internal structure | the same keys, in the same order |

The fork changed none of the three, which is the reading that matters: continuing a codebase
continues its deviations too, so a migration is not a licence to delete a guard.

A multi-label pattern is refused rather than executed. `(:City:Country)` means "carries both
labels" — on the conformance fixture, no rows — and both engines answer it as a union: measured 3
rows for `(:Country:City)`, 2 for `(:City:Country)`, on a graph where no node carries both; on a
five-node fixture, 5 rows for either order on both engines (`packages/node/src/cypher-limits.ts`
carries the table). A wrong row count
with no sign of being wrong is worse than a refusal, so the adapter throws
`NL2C_E_NOT_SUPPORTED` and names both labels. `(:A|B)` on a *relationship* is a union by
definition and is accepted.

The generator's vocabulary match is a **word** match, not a substring match. This is a correctness
rule, not a nicety: `includes` made "velocity" name the label `City` (v-e-l-o-**city**),
"capability" name `Cap`, and "popular" name the predicate `population`, so a question about speed
was answered with a table of cities — a wrong answer with no refusal, no empty result and nothing a
status could notice. A regular plural still matches (`cities`, `y→ies`, `+es`), and an IRI is read
by its local name, after the last `/` **or** `#`.

### Your vocabulary is quoted, so you can name your own columns

Every word the Cypher generator takes from your schema — labels, relationship types, property names,
and the aliases it projects them under — is emitted **backtick-quoted**. That is not cosmetic. Cypher
fixes a grammar and your schema does not know it, so a perfectly ordinary column called `order` is a
parser error in an unquoted query:

```
Parser exception: mismatched input 'order' expecting PRIMARY (line: 1, offset: 61)
CREATE NODE TABLE City(id STRING, name STRING, label STRING, order INT64, population INT64, PRIMARY KEY(id))
```

Quoting is unconditional rather than "only when needed", because the alternative needs a complete
list of reserved words, and that list belongs to the engine version rather than to this library —
`order` looks like a column name to every reader who is not a parser. Two names are refused rather
than quoted: an empty one (`NL2C_E_INVALID_INPUT`), and one containing a backtick, because the Cypher
grammar has no escape for it — a name written with a doubled backtick is read as a name *containing* those two
characters, so quoting it would name something the caller did not write.

Two consequences worth knowing:

- **A node property called `id` is data, and a property called `__key` is refused.** The adapter adds
  one column of its own to address nodes — `__key` — because `id` is what real fixtures call their
  identifier: LDBC spells it `ID`, and `RETURN p.id` is the most common projection in a Text2Cypher
  corpus. When that column was itself called `id`, a fixture declaring `id` was two sources of truth
  for one word and the load refused it; since round 298 the fixture's `id` is a property like any
  other and reads back as the fixture wrote it. `__key` is the name that is refused, because no data
  declares it and a fixture that did would collide with the key the adapter adds.
- **A schema property called `label` still answers.** The catch-all derives a column from
  `labels(n)`; when your schema already owns the name `label`, the derived column becomes `label_1`
  rather than a second column with the same name (which the embedded engine refuses with a binder
  error on every call). Your column keeps its name; the derived one moves.

Every rule in that table is asked by at least one golden case, and a build fails if one is not: a
rule is a predicate over questions, so a rule no question reaches runs zero times, and zero times
does not appear in any coverage percentage. See `uncoveredRules` in
`packages/devkit/src/graph-golden.ts`.

A `CONSTRUCT` or `DESCRIBE` travels as triples rather than as a table, which is what makes
`kind: 'GRAPH'` reachable: `envelopeOf` sets `form: 'triples'`, the classifier reads `triples`
before it counts columns, and the text card counts the subjects as nodes. See
`docs/design-contracts.md` for the capability boundaries and
`packages/devkit/src/graph-golden.ts` for the cases a deployment can replay.

### 9.2 When the rule table cannot place the question

The generator in §9 is a table of six Cypher rules and three SPARQL rules. It is deterministic,
free, and narrow on purpose: its vocabulary comes from your schema, so it answers the questions
that name a class and a measure, and refuses the rest. That refusal is a signal, not a dead end —
`delegate` is where a model goes.

```ts
import { createHttpProvider } from '@agentix-e/nl2charts-ai/llm';
import { createGraphAsk, createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';

const provider = createHttpProvider({
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: process.env.DEEPSEEK_API_KEY,
  model: 'deepseek-chat',
});

const ask = createGraphAsk({
  ports: [port],
  delegate: createGraphLlmGenerator({ provider }),
  // 'llm-first' is the default; 'rules-first' spends a call only on a refusal.
  strategy: 'llm-first',
});
```

**Three arms, one option — and the default is the one that measured better.** `llm-first` asks the
model on every question. `rules-first` asks it only when the rule table refuses, which sounds like
the cheaper design until it is measured: the rule table does not only answer questions it
understands, it also answers some it does not, with a plausible table about a different question —
and a generator that answers rather than refuses cannot be corrected by the model behind it.
`bench:graph` runs all three against the same twenty questions:

```
rules:      3/20 agree, 17 answered, 0+0 tokens,      ¥0.0000
rules-llm:  5/20 agree, 20 answered, 1,966+238 tokens, ¥0.0058
llm:       13/20 agree, 17 answered, 13,167+1,644 tokens, ¥0.039
           (a second run of the same arm: 11/20, same 13,167 prompt tokens)
llm:       16/20 agree, 19 answered, 13,247+1,635 tokens, ¥0.040
           (after the DDL stopped describing every relationship as Person → Tag)
```

That is the whole argument for the default in four lines: the cheap-looking arm spends nothing and
gets a third of the answers, the arm that asks first costs two fen per question on this corpus, and
the last line is what happens when the prompt tells the truth about the graph — see §9.4. The 13
and the 11 are the same arm twice, which is why the 16 is reported against both: three questions is
outside the ±2 decode jitter this endpoint shows at `temperature: 0`, and the only change between
the runs was the relationship ends. `rules-first` remains supported for a deployment that will not spend a call, and without a
delegate both strategies are the same — a model-free deployment is unaffected.

**What the model may not do.** A delegated reply is checked before it is executed: it must be one
statement, it must be read-only (`CREATE`, `MERGE`, `DELETE`, `SET`, `DROP`, `CALL`, SPARQL
`INSERT`/`DELETE`/`LOAD` and `WITH … DELETE` are refused), and its declared kind must be one the
classifier can observe. "One statement" is counted per dialect: a `;` ends a Cypher statement, and
in SPARQL it separates predicate-object pairs inside a group pattern, so it only ends a statement
at group depth zero — a distinction that cost four multi-hop questions before it was made. A reply with no query, no kind, or a kind outside `RESULT_KINDS` is a
refusal with `NL2C_E_INVALID_INPUT`, not a guess. A provider that cannot be reached is
`NL2C_E_LLM_UNAVAILABLE`.

**What it costs is on the answer.** Every answer carries `evidence.generation`:

```ts
{ source: 'llm', promptTokens: 412, completionTokens: 38 }
{ source: 'rule' }   // no call was made; the token fields are absent rather than zero
```

**The prompt is the schema, spelled the way the tables are.** `schemaDdl` quotes every name with
the same `quoteCypherIdentifier` the fixture loader uses, and lists on each table only the columns
that table has — `SchemaProperty.labels` is what makes that possible. A prompt that claimed
`Post` had a `firstName` would produce a query about a column that does not exist, and the engine's
answer would be a binder error about the table rather than about the prompt that misled it.

### 9.3 The same measurement in SPARQL

`--suite sparql` reads twenty questions of the QALD idiom over a DBpedia-shaped fixture. What it is
not is QALD-9: that set's gold queries are written against a live endpoint holding DBpedia, so they
cannot be *executed* here, and execution agreement — the only measure this project trusts — is a
property of a query *and* the data it runs on. The question forms are the published set's; the
knowledge base is sixteen films.

The first reading was **rules 1/20 · rules-llm 4/20 · llm 3/20**, and the case list said what the
score could not: nine of the twenty refusals read *"the query ran and returned no rows"*, including
all five questions that name a film. The prompt carried nine predicate IRIs and no individuals, so
`<http://ex/film_Inception>` was not knowable from it — and an IRI alone would not have been enough
either, because `film_Inception` does not say "Inception" to anyone. A name is not derivable from
the identifier it was assigned.

`OntologySchema` now carries `OntologyEntity { iri, label }`, `schemaDdl` writes them after the
predicates, and the benchmark records the statement behind a refusal rather than only its message.
Two dispatches later, the same corpus and the same endpoint:

| prompt | rules | rules-llm | llm | prompt + completion (llm) |
|---|---|---|---|---|
| predicates only | 1/20 | 4/20 | 3/20 | 4,012 + 1,107 |
| predicates and individuals | 1/20 | 10/20 | 14/20 | 24,712 + 1,077 |
| individuals, compared by identity | 1/20 | 13/20 | 19/20 | 24,712 + 1,076 |

The second row costs six times the prompt tokens of the first and moves the arm by eleven
questions, which is the argument for paying for vocabulary in a prompt rather than hoping the model
infers it. The prompt tokens are identical to the digit across the last two rows, because the prompt
is a function of the fixture; only the completion moves.

**The third row is a fix to the instrument, not to the pipeline.** Five of the six misses in the
middle row returned exactly as many rows as the human query — seven films, four actors, one actor,
two directors, three films — and each was the same answer spelled differently: the model projected
`?film`, the human projected the film's name. Scored as a multiset of cells that is a disagreement;
as an answer to "which films" it is the same seven films. The comparison now resolves a cell through
the vocabulary the schema declares, so an individual compares by what it names. A different
individual still fails, and with no vocabulary to expand the strict comparison is what remains.

**What the rule arm's 1/20 means.** Three rules, all of them a single pattern `?s <predicate> ?o`
with no constant, so a question that names a film is answered with every triple the predicate holds
— and one of those answers happens to be a "yes" a constant "yes" would also have earned. It is the
Cypher arm's pathology in a language with half the rules.

**The one remaining miss was a gap in the fixture, not in the generator.** *"How many films are in
the knowledge base?"* was answered 60 — every named individual — because the ontology had no class
assertion and so could not express "film"; the human query reached for `releaseYear` as a proxy.
The fixture types its individuals now, the DDL writes `# class <http://ex/Film>`, and the gold
query counts the class.

**A SPARQL reply that aggregates without `GROUP BY` is not a query, and the library now writes the
clause.** SPARQL 1.1 requires a query whose projection aggregates to group by every plain projected
variable; a store that reads the specification refuses the string rather than guessing a grouping. On
Spider4SPARQL that one sentence was 135 of 487 wrong answers, and adding the clause made all 135
runnable — 46 of them returned the human query's rows, 4.45 points on 1,034 questions for no tokens.
`createGraphLlmGenerator` applies it to a `sparql` plan before the statement leaves the library
(`regroupByAggregate`, exported from `@agentix-e/nl2charts-ai/graph`), for the same reason it repairs
a Cypher quoting: a statement the grammar does not describe is not a control, it is an engine error.
It is not an option, because there is no configuration in which the ungrouped text is the text a
caller wanted, and it moves nothing else: no aggregate, already grouped, or a projection with no plain
variable returns the statement untouched. `delegated.grouped` names the keys when it fired, and
`delegated.rewrites` carries `'group'`, so an artifact can attribute an answer to the clause rather
than to the model.

### 9.4 The prompt is a statement about the store, and it has to be true

Three readings moved the SPARQL arm from 16/20 to 20/20, and each of them was a sentence the prompt
was not saying or was saying wrongly:

| what the prompt said | what the store holds | cost |
|---|---|---|
| every relationship type runs `FROM <first label> TO <second label>` | twenty-five types, no two of them sharing an end | six binder errors per Cypher run |
| a `;` means two statements | in SPARQL it separates predicate-object pairs | four multi-hop questions refused |
| `<birthPlace>` | Person → City, and `country` City → Country | `?person birthPlace <country_UK>`, which returns nothing |

The fixes are the same shape as `SchemaProperty.labels` was: the store knows, the schema was
dropping it, and a model reading the dropped version writes a query about a graph that does not
exist. `GraphSchema.relationshipEnds` carries the (type, from, to) triples the adapter already
builds; `OntologyPredicate.from`/`to` carry the classes a predicate has been seen on and to, derived
from the same `rdf:type` triples the fixture writes; and a schema that declares neither is written
as `FROM * TO *`, because unknown is a fact and a guess is not.

**Pruning rides on the same vocabulary.** `createGraphLlmGenerator({ prune: true })` — the default
since round 292 — keeps only the individuals a question names:

| prompt | rules | rules-llm | llm | llm-pruned | prompt+completion (llm / pruned) |
|---|---|---|---|---|---|
| classes, no ranges | 1/20 | 13/20 | 19/20 | 16/20 | 25,592+1,182 / 6,787+1,178 |
| classes and ranges | 1/20 | 14/20 | **20/20** | **20/20** | 26,532+1,177 / 7,727+1,175 |

The first row is why the default was not flipped on the first measurement: three questions behind
for sixty percent less money looks like pruning costs accuracy. It did not. Those three were
questions about a chain the prompt could not describe at all, and the full schema could not describe
it either — it carries every individual and no statement of what any predicate connects. With the
ranges in, both arms answer all twenty, and the pruned one does it for 71% fewer prompt tokens.

Pruning is offered for an ontology and refused for a graph, and the reason is measured rather than
stylistic: a Cypher question that says "people who live in Glasgow" names `Place` nowhere — the
thing it names is a *value*, and a graph schema does not carry values — so a lexical rule would drop
the one table the answer needs. An ontology's individuals are in the schema with the labels a person
uses, which is what makes the same rule sound there. `test/graph-prune-bench.test.ts` holds both
promises: every IRI the SPARQL gold queries use survives pruning, and the Cypher prompt is
byte-identical.

### 9.5 A rule describes the columns its table has

The schema has carried `SchemaProperty.labels` since round 289 — the list of tables a column was
seen on — and the rule table never read it. `PROPERTY_QUERY`, the catch-all, projected the store's
first non-numeric column onto whatever label the question named:

```
MATCH (n:`Post`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`pid` AS `pid`
```

`Post` has `content`, `browserUsed` and `language`, and no `name`. Kuzu's answer was the same every
time — *"Binder exception: Cannot find property name for n."* — for **seven of the twenty** LDBC
questions. A statement the store cannot bind is worse than a refusal: it has the shape of an answer,
it costs a round trip to discover, and it says nothing about which of the seven was misread.

`propertiesOf(schema, label)` now reads the list the schema already carries, and `nameOf` states
what a name is: a column called `name`, or a label's only non-numeric column. `Person` has
`firstName`, `lastName` and `browserUsed`, so "which persons" has no single-column answer and the
rule refuses — with a message naming the label, because the reader of that error is deciding whether
the schema or the question is the thing to change. A property that names no labels stays *shared*: a
hand-written schema declares a vocabulary, and the absence of `labels` means "not stated", not "no
table has it".

The seven questions became refusals, not answers, and that is the point: a rule table's ceiling is
its vocabulary, and a table cannot be corrected into understanding.

### 9.6 Relationships, spelled as the answer

`CREATE REL TABLE postHasCreator(FROM Post TO Person)` states the type and the direction. To write it
the model has to re-arrange it into `(:Post)-[:postHasCreator]->(:Person)` — and in round 292 three
of the four Cypher questions it missed were that re-arrangement, done backwards, on the two
`*HasCreator` relationships:

```
MATCH (p:`Person`)-[:`commentHasCreator`]->(c:`Comment`)   -- the store has Comment → Person
```

`createGraphLlmGenerator({ relationshipForm: 'pattern' })` writes the relationships as the pattern an
answer must contain, and nothing else changes: node tables keep their columns, because a column list
has no pattern form. A relationship whose ends the schema does not declare stays
`CREATE REL TABLE ... (FROM * TO *)` under either spelling — a pattern needs two endpoints, and
inventing them to keep the form uniform is the guess that line exists to refuse.

**Nothing is assumed, and the hypothesis did not survive.** `llm-pattern` is a bench arm — same
corpus, same model, same twenty questions, one line of prompt changed. Measured over three samples:

| arm | pass | mean | prompt+completion | ¥ per sample |
|---|---|---|---|---|
| `llm` (DDL) | 17, 17, 16 | **16.67** | 13,247+1,646 | ¥0.0397 |
| `llm-pattern` | 14, 16, 17 | **15.67** | 12,867+1,650 | ¥0.0389 |

One question apart, on twenty questions whose one sigma is 1.8 — the two spellings are
indistinguishable, and the pattern form is 2.9% cheaper for nothing. The two arms do not even fail
the same questions: the pattern arm answered `exact-long-comments-alfredo`, whose reversed
`commentHasCreator` had been stable for two rounds, and lost `exact-commenters-on-cate-posts`, where
it wrote `-[:commentHasCreator]-` — undirected — and dropped the `replyOfPost` hop. A pattern is
copied, and what got copied was the shape rather than the arrow.

So the spelling is not the lever, and the default stays `'ddl'` for the reason it already had
(the Kuzu Text2Cypher study) rather than because this arm confirmed it. `llm-pattern` stays as an
arm: it is how the claim was tested, and how the next version of the claim will be tested.

### 9.7 A ruler that credits a constant

The rules arm read 3/20 before this round. Reading the three cases instead of the number found one
statement — `MATCH (n:Tag) RETURN n.name, n.pid` — repeated three times, for three questions whose
answer happened to be "Yes". The comparison treated *any* non-empty result as a yes, so a table of
nine tags answered "is there a person with the last name Gurung who moderates a forum tagged
Norah_Jones" as well as a table of one Gurung did.

A yes/no case is now compared two ways and no third:

| the answer is | compared by | why |
|---|---|---|
| a single boolean cell | its truth | `count(x) > 0 AS present` is a complete answer, and comparing its rows against the human's list of witnesses would call it wrong |
| anything else | its rows, exactly as an exact question | nine tags are not a witness, and a ruler that says they are cannot tell a correct answer from a constant |

The cost is stated in the docstring rather than discovered later: a correct yes/no answer that
returns a *different* witness column from the human's is scored wrong. Answering with a truth costs
nothing and is always accepted.

**The rules arm reads 0/20 now.** Ten questions answered, all of them wrong, ten refused. That is the
truth the old rule was hiding, and it is the strongest evidence for the default the product ships
with: `llm-first`.

The reading, three samples per model arm on the same twenty questions:

| arm | pass (samples) | mean | answered | prompt+completion | ¥ per sample |
|---|---|---|---|---|---|
| `rules` | 0 (deterministic) | 0.00 | 10 | — | 0 |
| `rules-llm` | 7, 7, 7 | 7.00 | 19 | 6,606+828 | ¥0.0198 |
| `llm` | 17, 17, 16 | **16.67** | 19 | 13,247+1,646 | ¥0.0397 |

`rules-llm` costs half of `llm` and answers 7, and the seven are the model's, not the table's: every
question the table placed was wrong and stayed wrong. Per correct answer it is the more expensive of
the two (¥0.0028 against ¥0.0024), which is what a floor looks like when it is not a ceiling.

**The three questions `llm` still misses, read one at a time:**

1. `bool-justine-safari-post` — `(p:Person)-[:postHasCreator]->(post:Post)`, reversed, in both
   spellings and every sample. The question says the person wrote a post and the schema says the edge
   runs Post → Person: the model's reading of the sentence outranks the line it was given. Undirected
   would be right, and nothing in the prompt asks for it.
2. `exact-long-comments-alfredo` — the same reversal on `commentHasCreator`, and the same fix.
3. `hop-johansson-knows-tallinn-graduate` — the persons are right: `RETURN DISTINCT p.pid,
   p.firstName, p.lastName` against a gold that projects the two names. An identifier added to a
   correct set is scored wrong, and that is the stated cost of a comparison that will not accept
   `RETURN *`.

Two more things the artifacts said, once they were read case by case:

- **One gold query was asking a different question.** `bool-amit-knows-mit-student`'s published
  query — `(p)-[:studyAt]->(o), (p)-[:knows]->(p2)` — asks whether a person who studies at MIT knows
  anybody. On LDBC's SF1 graph the answer coincides with "No"; on this fixture Amit studies at MIT,
  so the query returned Thomas Brown and the case answered "Yes" to its own annotation of "No". The
  gold asks the question now, and the answer is a real "No" that a generator returning "does Amit
  know anyone at all" gets wrong.
- **One sample is not a reading.** `--samples k` reports every sample and its spread, because this
  endpoint is not deterministic at `temperature: 0` — the same prompt read 13/20 and then 11/20 in
  round 289. A two-question difference between two arms is not a difference until the spread is
  smaller than it, and the artifact keeps the samples so that it can be checked rather than assumed.

### 9.8 Three sentences, and the three questions they did not fix

Round 293 left three Cypher questions wrong and a hypothesis about each: two arrows written backwards
against a DDL line that says `FROM Post TO Person`, and one answer carrying an identifier the question
did not ask for. Both are things the prompt never says, so the prompt was given a sentence for each,
and the sentences were sold as arms instead of shipped as defaults. Three samples per arm on the same
twenty questions:

| arm | one sentence added | pass (samples) | mean | prompt+completion | ¥ / sample |
|---|---|---|---|---|---|
| `llm` | — | 16, 17, 17 | **16.67** | 13,247+1,654 | ¥0.0397 |
| `llm-stated` | where a link is stored | 16, 16, 15 | 15.67 | 14,027+1,623 | ¥0.0411 |
| `llm-columns` | project only the named columns | 13, 15, 13 | **13.67** | 13,947+1,670 | ¥0.0412 |
| `llm-both` | both | 16, 15, 16 | 15.67 | 14,727+1,630 | ¥0.0425 |
| `llm-pattern` | relationships as patterns (round 293) | 14, 16, 16 | 15.33 | 12,867+1,656 | ¥0.0390 |

None of them helped, and the sentences were not vague — they said exactly the thing that was being got
wrong:

```
Each relationship line says where the link is stored: `FROM A TO B` means the A row
holds the link, so the arrow follows the schema and not the word order of the question.
```

`exact-long-comments-alfredo` produced `(p:Person)-[:commentHasCreator]->(c:Comment)` in **every
sample of both arms**, the one with the sentence included. The sentence did not survive contact with
the model's reading of the sentence *in the question*.

**Why the projection sentence lost three questions.** It is the one that cost something, and the
mechanism is worth stating because it is not obvious: it turns yes/no answers into witness rows. "Is
there a person who lives in Paris and is interested in Cate_Blanchett?" is answered by
`RETURN COUNT(*) > 0`, which is a complete answer; told to project exactly the columns the question
names, the model projects a *person* — `RETURN p.pid LIMIT 1` — and the store has no such person, so
the query returns nothing and the answer is indistinguishable from a refusal. Three of the twenty
questions are yes/no, and two of them moved that way. The third loss,
`hop-most-comments-by-place`, went through a `hasType` hop the store does not have — an invented
chain, not a projection, and not every loss in a row is attributable to the column being varied.

**So the prompt is not the lever, and the plan is.** The schema already knows which way each
relationship runs:

```
CREATE REL TABLE commentHasCreator(FROM Comment TO Person);
```

A pattern whose arrow contradicts that matches nothing in any dataset this store can hold, and its
reverse is the only pattern of that type between those two labels that does.
`repairCypherArrows(query, schema)` flips it before the query is executed:

| | `llm` | `llm-repair` |
|---|---|---|
| pass (3 samples) | 16, 17, 17 → **16.67** | 18, 19, 19 → **18.67** |
| `bool-justine-safari-post` | 0/3 | **3/3** |
| `exact-long-comments-alfredo` | 0/3 | **3/3** |
| tokens | 13,247+1,654 | 13,247+1,642 |

Same prompt, same tokens, no second call — the statement is edited, not re-asked. The aggregate is
two questions and one sigma here is 1.8, so the mean alone would not settle it; what settles it is
that the two questions were fixed *mechanically*, on identical prompt bytes.

`bool-justine-safari-post` wrote the reversed arrow in **fifteen samples out of fifteen** across the
five arms without the repair. `exact-long-comments-alfredo` wrote it in **twelve of fifteen** — and
the three that passed are the interesting part: one guessed the direction right, and two reached for
the **undirected** `-[:commentHasCreator]-`, which binds either way and is the same answer the repair
computes. A habit that works two times in three is not a mechanism; the repair makes it one.

The repair refuses four cases, each with a test: an undirected pattern (`-[:T]-` already matches
either side), a type the schema declares in both directions (the arrow was a choice), a node with no
label (no pair to compare against), and a type the schema does not declare (the binder is the
authority on names). When it cannot tell, it does nothing — which is the only safe answer and the same
one the prompt gives.

**The default moved.** `createGraphLlmGenerator({ provider })` repairs arrows now; `repair: 'none'`
is the ablation and is what the `llm` arm runs. The first version of the repair scored 17.33 and left
two questions untouched, because both were written with the variable quoted —
``MATCH (`p`:`Person`)-[:`commentHasCreator`]->(`c`:`Comment`)`` — and the segment pattern accepted
only a bare variable. A quoting habit is not a different pattern; that defect is now two tests, and
it was found by reading the artifact rather than by reading the score.

### 9.9 An identifier is an address, not an answer

The paragraph that stood here said the last failing question was a semantic misreading — "graduates of
Tallinn_University" taken for the city of Tallinn, one hop too many. That was wrong, and the artifact
says so. The query round 294 could not pass was:

```cypher
MATCH (p1:Person)-[:knows]->(p2:Person)-[:studyAt]->(o:Organisation)
      -[:organisationIsLocatedIn]->(pl:Place)
WHERE p1.lastName = 'Johansson' AND o.type = 'university' AND pl.name = 'Tallinn'
RETURN DISTINCT p1.pid, p1.firstName, p1.lastName
```

Four hops — the same four as the gold query — the same filter, and the same single row. The difference
is the `pid`. The question asks *which persons*; the answer it wants is the two name columns, and a
business identifier printed beside them is an address on the envelope.

The same reading corrected a second diagnosis. `hop-toronto-churchill-comment` was recorded as an
invented `commentHasTag` edge; that edge exists in the fixture and the sample used it in the declared
direction. What the sample did instead was write `(p)-[:commentHasCreator]->(c:Comment)` while `p` had
been declared a `Person` in the previous pattern of the same `MATCH` — a label the statement does say,
just not twice.

**Two rewrites, both in the plan, neither in the prompt.** The prompt had already been tried: a
sentence saying "a column the question did not name is an extra column" scored 13.67 against 16.67,
because it also changed how yes/no questions are answered (see §9.8). A sentence cannot separate "an
extra column on a row-shaped answer" from "the row is the answer"; a rewrite of the projection can,
because it can see the columns.

```ts
const schema = { ...cypherSchemaOf(fixture), identifierProperties: ['pid'] };
const trimmed = trimUnaskedColumns(query, question, schema);
// { query: '… RETURN DISTINCT p1.`firstName`, p1.`lastName`', dropped: ['pid'] }
```

The rule is deliberately narrow: only a bare `var.property` is judged (an aggregate, an expression or
`RETURN *` is left to the binder), only a property the schema declares as an identifier is dropped,
never when the question names one (`Show me the IDs of all posts` — four corpus questions do), and
never when it would leave the projection empty, which is why a yes/no answer that returns one
identifier is untouched.

| arm | pass (3 samples) | mean | what it is |
|---|---|---|---|
| `llm-repair` | 19, 19, 19 | **19.00** | round 294's default, with the label table |
| `llm-trim` | 20, 20, 20 | **20.00** | `llm-repair` plus the column rule |

Same prompt bytes, same token count (39,741 prompt / 4,903 completion over three samples), one second
call nowhere. The two queries for the failing question are byte-identical except for `p1.pid`, so the
pass is that column and nothing else — which is the kind of evidence a mean cannot give you.

**The label table.** A variable is one variable for the whole statement, so a label written once is a
fact about every pattern that uses the name. `repairCypherArrows` now reads those and uses them for a
node written bare — `` (`p`)-[:commentHasCreator]->(`c`:`Comment`) `` is repaired when `p` was declared
a `Person` in the pattern before it. Two cases are still refused: one variable carrying two different
labels (the statement is already empty), and any statement that opens a subquery (`CALL {`, `EXISTS {`),
where a label declared inside a scope that has ended is not in force outside it.

**The default moved, again on a reading.** `createGraphLlmGenerator({ provider })` now repairs arrows
*and* trims unasked identifiers; `repair: 'none'` and `trimIdentifiers: false` are the ablations, and
they are what the `llm` and `llm-repair` arms run.

A schema that does not declare an identifier has nothing trimmed: `CypherEngineOptions.identifierProperty`
is what says which column addresses a row, and a loaded graph has no primary key to infer it from.

### 9.10 The board, as an instrument

The numbers above are means over samples, and a mean without its interval is a claim without its
resolution. `pnpm bench:graph:board` reads the artifacts a dispatch already uploaded — no model is
called, nothing is re-run — and prints each arm with the interval its rate supports, its per-category
census, and the price of one question:

```
pnpm bench:graph:board --artifact eval/out/graph-cypher-llm-trim.json --cases
cypher · llm-trim  3 samples · 20/20 (100.0%) [95% CI 83.9%–100.0%]
  · aggregation 5/5, boolean 5/5, exact 5/5, multi-hop 5/5 · ¥0.040/sample, ¥0.0020/question
```

Three choices in that line are deliberate:

- **The interval is computed over questions**, not over `samples × questions`. Three readings of the
  same twenty questions measure the endpoint's stability; they do not buy precision about the
  corpus, and an interval at `n = 60` would be a claim that a third reading of one board says
  something about other boards. On this corpus the width is the headline: `llm` reads 16.67
  [62.1, 93.9] and `llm-trim` 20/20 [83.9, 100], so the two overlap and the difference is
  established mechanically — the queries are byte-identical except for the rewrites — rather than
  statistically.
- **A category's denominator counts a question once**, however many samples were read. A census
  whose parts do not add to the board's is how a rate on twenty becomes a rate on seventeen.
- **`--cases` splits a miss every sample made from one that only some did.** The first is a defect in
  a rule; the second is an endpoint's coin flip, and pooling them is quoting a rate nobody can act
  on.

**A pair is a different question from a rate, and it is the one that settles an arm.**
`--pair cypher:llm,llm-trim` reads both artifacts and compares them question by question; an arm name
that two suites share must be written `suite:arm`, because both corpora have an arm called `llm` and
a bare name would silently pick the first board:

```
pnpm bench:graph:board --artifact eval/out/graph-cypher-llm.json \
  --artifact eval/out/graph-cypher-llm-trim.json --pair cypher:llm,llm-trim
pair cypher:llm → llm-trim  +4/−0 (p=0.125), +3/−0 (p=0.250), +3/−0 (p=0.250)
  · pooled +10/−0 over 3 reads of the same 20 questions (p=0.002, correlated)
```

The pooled p is labelled correlated on purpose. Three reads of one corpus are not sixty independent
questions, so the pooled figure is optimistic; what it is not is a guess — every flip is counted
question by question, and in this pair no question moved away from the shipped arm in any read.

`--write eval/graph/metrics.json` is what the registry resolves: `bench:coverage` prints the two
graph rows, and the number they resolve against was written by this tool from the artifacts rather
than typed into a document.

**A board at 100% cannot rank.** Both graph boards read 20/20 on the shipped path, which means every
further rule change is unfalsifiable on them — the next measurement has to come from a corpus with
questions this product gets wrong. That is why the registry files both fields as `instrumented`
against CypherBench and Spider4SPARQL rather than as `measured` against their own twenty questions.

### 9.11 A second graph, because one graph cannot separate a rule from a habit

`--suite` takes three corpora: `cypher` (LDBC's social network, twenty questions a human wrote),
`sparql` (a DBpedia-shaped ontology) and `cinema` (a second property graph, twenty questions
written here). The third one exists because a single schema cannot answer the question the
generator's own docstring asks: does it read the schema it is handed, or does it remember the one it
was built against?

```
pnpm bench:graph --suite cinema --arm rules        # free: the deterministic floor
pnpm bench:graph --suite cinema --arm llm --live   # 60 calls, about ¥0.08
```

The cinema graph shares no label, property, relationship type or constant with LDBC's, stores its
relationships in the direction the sentences go (`(a:Actor)-[:actedIn]->(f:Film)` rather than
`Person <-[:postHasCreator]- Post`), gives `Film` a `budget` before its `runtime`, and declares one
relationship type — `bornIn` — between two different label pairs. The corpus keeps the same four
categories at the same counts (5/5/5/5) so that a cross-schema comparison is not a comparison of two
mixes.

**What it read, on 20 questions and 3 samples each:**

| arm | cypher | cinema |
|---|---|---|
| `llm` | 16.67/20 (83.3%) [62.1, 93.9] | 16.00/20 (80.0%) [58.4, 91.9] |
| `llm-repair` | 19.00/20 (95.0%) [76.4, 99.1] | 16.33/20 (81.7%) [60.2, 92.9] |
| `llm-trim` | **20/20 (100%)** [83.9, 100] | **16.33/20 (81.7%)** [60.2, 92.9] |

Two conclusions, and the second one is the useful one:

1. **The rewrites are a property of the corpus, not of the model.** On LDBC, repair and trim are
   +7/−0 (p = 0.016) and +10/−0 (p = 0.002) against the base arm. On cinema they are +2/−1 and
   +3/−2, both p = 1.00 — no separation, flips in both directions. The arrow repair has nothing to
   fix where the store already runs the way the sentence does.
2. **Multi-hop is the category that is weak on both.** `exact` and `aggregation` read 5/5 on both
   graphs, `boolean` 5/5 and 4.3/5, `multi-hop` **5/5 and 2/5**. The three persistent cinema misses
   are all shapes rather than dialects: a `WITH` that added the film to the grouping key so a count
   per group is always 1; a top-1 that feeds a join; and a question whose subject is a `Director`
   answered with the `bornIn` pair that starts at an `Actor`.

A rate on twenty questions is a point, and an interval on twenty questions is wide. Both are printed
with the rate; neither is a leaderboard row, which is why the registry keeps CypherBench and
Spider4SPARQL at `instrumented`.

### 9.12 A name belongs to a label, and only the store knows which

Two rewrites decide a Cypher plan's shape from the schema: an arrow that contradicts the declared
ends is flipped, and an identifier column the question did not name is dropped. Neither can help
with the other half of the problem — which label a *name* belongs to.

```
Question: Which films were filmed in the country where Mira Kestrel was born?
Prompt:   ... CREATE NODE TABLE Director(code INT64, fullName STRING, birthYear INT64) ...
Model:    MATCH (a:Actor)-[:bornIn]->(c:Country) ... WHERE a.stageName = 'Mira Kestrel'
```

She is a `Director`, and `Director` has no `stageName`. The statement is executable, the answer is
empty, and it was empty in fifteen samples out of fifteen on the cinema graph. Nothing in the schema
could have told the model otherwise: it says `Director` has a `fullName` column, not that
`'Mira Kestrel'` is a value in it.

```ts
import { valueOwnersOf, createCypherEngine } from '@agentix-e/nl2charts-node/graph';
import { createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';

// One scan per text column, read once and answered from memory afterwards.
const valueOwners = await valueOwnersOf(engine, schema);

const delegate = createGraphLlmGenerator({
  provider,
  repair: 'arrows',
  trimIdentifiers: true,
  valueOwners,          // its presence is the switch; there is no second flag to disagree with it
});
```

A deployment usually wants the reader form rather than the value: reading every text column is a
scan whose cost depends on the store, and a generator that read it per question would make a
thousand questions a thousand scans of the same tables.

```ts
const delegate = createGraphLlmGenerator({
  provider,
  valueOwners: () => valueOwnersOf(engine, schema),   // read once, on the first plan
});
```

The result is kept for the life of the generator, and so is a rejection: a store that could not be
read is not going to be readable on the next question, and retrying would turn one failure into
twenty.

The rewrite moves both halves of the constraint — the label and the column — and only when three
things hold: the column the statement named was read **whole** (`valueOwnersOf` marks a column whose
scan hit `limit` as capped, and any capped column refuses the whole index, since "exactly one column
holds this value" is a claim about all of them); **exactly one** other column holds the value (a name
that is both an actor's and a director's names no single entity); and the **rest of the statement
still binds** under the new label, both its columns and its relationships. Any of the three missing
and the statement is left alone, which is the same answer as "I cannot tell".

What that buys, measured on statements a paid run had already produced — no model calls, because the
rewrite is a function from statement to statement and the statements were on disk:

```
pnpm bench:graph:replay eval/out/graph-cinema-llm-trim.json
```

| corpus | before | after | statements rewritten |
|---|---|---|---|
| cinema | 48/60 | **51/60** (+3/−0) | 3, all one question's samples |
| cypher (LDBC) | 60/60 | 60/60 (+0/−0) | 0 |

The second row is as important as the first: the same rewrite, on a graph where every name is a
`Person` with one `fullName`, does nothing at all.

`pnpm bench:graph:replay` refuses an artifact whose arm never ran the two schema rewrites, because
value linking is the last step and a replay over `llm` would be a pipeline this repository does not
have. Replaying an `llm-link` artifact is a test of the rewrite's idempotence rather than a second
measurement: a statement that has already been relinked finds its constant where it belongs.

### 9.13 A statement that returned nothing is not an answer

Every rewrite above edits the *statement*, reading the schema or the store. None of them can help
with the one fact only the *result* carries: the statement ran, named real tables, and returned no
rows. On the cinema graph one question did exactly that in six samples out of six —

```
Question: Which directors made films that were filmed in more than one country?
Model:    MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country)
          WITH d, f, COUNT(DISTINCT c) AS countryCount WHERE countryCount > 1
          RETURN DISTINCT d.fullName
Result:   no rows
```

The grouping key `f` sits between the director and the counted country, so every group is one film
and the filter can never pass. The question asks about a director's films taken together. Nothing in
the schema says which of the two readings is meant; the empty result is the only evidence there is.

The SQL pipeline has had a turn for that for a long time. The graph path refused and stopped, which
made the graph capability a subset of the one it shares a message budget with. `emptyRetry` closes
the gap:

```ts
const ask = createGraphAsk({
  ports: [port],
  delegate,
  emptyRetry: 'diagnosed',   // the diagnosis, or 'blind' for the control
});
```

The turn is a conversation rather than a repair: the model sees its own reply, then the statement it
wrote and the four causes that produce an empty result on a schema it has just read — a literal
spelled the way the question spells it and not the way the store does, a join whose keys do not
compare, a condition stricter than the question asked, and a group finer than the question asks.

The fourth was added after the first reading of this arm, not before it. Three samples per arm on
the cinema graph with the three-cause message: `llm-retry` 18.00 [17, 19] and its blind control
18.00 [18, 18], against `llm-link`'s 18.33 — a wash, and on the question the turn exists for, one
recovery in three samples against none in three for the control. Two of the three rewrite turns
wrote the same grouping back, which is the shape of a diagnosis that never named the cause it was
looking at: the three listed causes are all about *filters*, and this query's defect is a grouping
key.

Naming it changed the reading, and the change is attributable rather than statistical:

| arm | cinema (3 samples) | `hop-directors-two-countries` | tokens a sample |
|---|---|---|---|
| `llm-link` (no turn) | 18.33 [18, 19] | 0/3 | 8,729 |
| `llm-retry-blind` (control) | 18.00 [18, 18] | 0/3 | 9,353 |
| `llm-retry`, three causes | 18.00 [17, 19] | 1/3 | 9,529 |
| `llm-retry`, four causes | **19.00 [19, 19]** | **3/3** | 9,574 |

The last row's recovered statement is the gold query's grouping — `WITH d, COUNT(DISTINCT c)`, not
the per-film one the first turn wrote in every sample of every arm before it. The control never
recovered.

The mean is not the evidence, and the table above says so if it is read honestly: three questions
moved between `llm-link` and the four-cause arm, and only one of them involves the turn.

| question | `llm-link` | `llm-retry` | turn fired | attribution |
|---|---|---|---|---|
| `hop-directors-two-countries` | 0/3 | 3/3 | 3/3, recovered 3/3 | the mechanism |
| `bool-short-film-in-chile` | 2/3 | 3/3 | 0/3 | endpoint variance (+1) |
| `bool-icelandic-narrator` | 3/3 | 1/3 | 0/3 | endpoint variance (−2) |

So the net +2 passes are +3 from the mechanism and +1/−2 from an endpoint that moved on questions
the turn never saw. What is claimed is the mechanical statement: **on the question the turn exists
for, it fired three times, recovered three times, and wrote the gold grouping; before it, six
samples across two arms had never produced that query.** What is not claimed is that the arm is worth
+0.67.

That is still enough to move the default, because the thing being priced is not the mean of a
twenty-question corpus that happens to contain one empty result: it is a refusal turned into an
answer, at the cost of one call, on questions where the alternative is nothing. **`emptyRetry` is
`diagnosed` unless a deployment says otherwise**, and `off` is the ablation that prices it.

What it costs is one call on the questions that would otherwise have been refused — the corpus-wide
+9.7% is that call spread over twenty questions, one of which returned nothing. Per correct answer
the price is 476 → 504 tokens, +5.9%, for +3.3pp of accuracy.

```
assistant: {"query": "MATCH (`d`:`Director`)-... WITH `d`, `f`, COUNT(DISTINCT `c`) ..."}
user:      That statement ran without error and returned no rows: ...
```

It is safe to have on by default in a way a prompt sentence is not, and the reason is structural: it
can only fire on an answer the classifier had **already** refused (`NL2C_E_EMPTY_RESULT`). An answer
that returned rows never reaches the turn, so it cannot turn a correct answer into a wrong one. What
it costs is one call on the questions that were already wrong.

What it does with a second failure is stated rather than left to taste:

| second turn | kept | why |
|---|---|---|
| returns rows | the second statement | it answered; `recovered: true` on the evidence |
| also returns nothing | the second statement | both are wrong, and the later one was written with the extra fact |
| does not run | the first refusal | a statement that ran is a better refusal than one that does not |
| never arrives | the first refusal | the endpoint's failure is not a fact about the question, but the call is recorded |

A third attempt has no reading behind it, so there is no third attempt. `evidence.retry` reports
`{ fired, recovered }` on both states: a turn that fired and did not recover is what prices the
mechanism on the questions it did not save, and a reading that counted only the recoveries would make
it look free.

The turn needs a statement a model wrote. Under `rules-first` a rule-placed question has no reply to
show back, and no turn is taken — the option's content is "here is the query you wrote", and there is
no one to show it to.

### 9.14 The values a predicate holds, and the turn a broken query earns

Two facts a SPARQL deployment usually has and usually forgets to send.

**A filter's literal is a spelling, not a word.** `?s :country "Switzerland"` returns nothing when
the store holds `"SUI"`, and no amount of grammar knowledge derives one from the other. The schema
type has carried individuals for that reason, but a triple store built from a relational dump has
millions of them and cannot list them; what it can list is the handful of distinct values a column
holds. That is `OntologyPredicate.values`, and it is the same fact `ValueOwners` carries for a Cypher
store:

```ts
const schema: OntologySchema = {
  name: 'valunet',
  classes: ['http://valuenet/ontop/singer'],
  predicates: [{
    name: 'http://valuenet/ontop/singer#country',
    numeric: false,
    from: ['http://valuenet/ontop/singer'],
    values: ['SUI', 'CHE', 'FRA'],          // what the store holds, not a vocabulary
  }],
};
```

The line becomes `# predicate <…singer#country> from …singer values "SUI"|"CHE"|"FRA"`, and when at
least one predicate has values the instruction gains one sentence saying what such a line means — a
sentence that is absent otherwise, because a rule about a line that is not there is a rule about
nothing. Six values are written per predicate and the rest are counted (`(+12 more)`), each value is
clipped at 24 characters and quoted through JSON, so a value holding a quote cannot break the line it
is on. On Spider4SPARQL this is the difference between a description of names and a description of
data: 46 of the answers the arm gained over a value-less description were filters.

**A statement that did not run earns a different second turn from one that found nothing.** If you
run the statement yourself and the engine refuses it, hand the sentence back:

```ts
const again = await generator.plan('sparql', question, schema, {
  previous: reply,              // the assistant turn: what the model wrote
  statement: reply,
  mode: 'diagnosed',
  failure: 'error at 5:2: expected GROUP BY',   // the engine's own words, clipped at 300 chars
});
```

`failure` is not a mode of `mode: 'diagnosed'`, and the two must not be folded together: "it ran and
found nothing" is a fact about the data, "it did not run" is a fact about the grammar, and a repair
loop that priced one as the other would report a parse error as an empty answer. The turn names the
two SPARQL rules that account for most refusals of this shape — an aggregate in `SELECT` needs every
plain projected variable in `GROUP BY`, and a subquery belongs in the group pattern — and nothing
else, because a correction that also taught the dialect would be a second prompt to maintain. On
Spider4SPARQL the same sentence rescued 40 of the 76 answers that survived the grouping clause and
still did not run, for ¥0.11 over the whole board.

Both facts are optional and both are absent-safe: a schema without values and a follow-up without a
failure produce exactly the prompt and the turn they produced before these fields existed.

**One sentence the generator adds by itself, and why it has to.** A predicate IRI with a `#` in it is
written in angle brackets and needs nothing else; but if a model abbreviates it with a prefix — which
it will, because `<http://valuenet/ontop/has_pet#ref-petid>` is long — the `#` inside the local part
starts a comment unless it is escaped as `\#`, and the parser then drops the rest of the line,
closing brace included. Measured on Spider4SPARQL: 121 of the 1,034 answers failed to parse for exactly
this, and the sentence that says it recovered 67 of them (45.65% → 52.13%). The generator writes the
sentence only when some predicate IRI holds a `#`, so an ontology under `/` sends the prompt it always
sent.

### 9.15 What the answers that did not answer were

A board that reports a total cannot be improved one rule at a time: "492 of 1,034 are wrong" does not
say whether the next sentence should teach `DISTINCT`, a filter's literal, or the escape above. The
dissection turns the total into mechanisms, and it is a file you can run:

```bash
tsx eval/text2sparql/failures.ts \
  --kg-dir eval/.cache/spider4sparql/kg \
  --corpus eval/.cache/spider4sparql/dev.json \
  --answers eval/out/sparql4-arm.json \
  --out eval/out/sparql4-failures.json \
  --statement-budget 30
```

It replays every answer through the same engine, and the same comparison, that produced the score —
`sameResult` is `diagnose(...).kind === 'equal'`, so the `equal` bucket is the number the board
counted rather than a second opinion about it. Each question lands in exactly one bucket:

| bucket | what it means | what would fix it |
|---|---|---|
| `equal` | the answer is the gold's answer | nothing; it is the score |
| `answer-would-not-run:bare-hash` | a prefixed name wrote `#` unescaped, so the rest of the line became a comment | the escape rule |
| `answer-would-not-run:stopped` | the statement overran its budget | a cheaper plan, not a different rule |
| `answer-would-not-run:other` | it did not parse for another reason | the engine's own sentence, kept as evidence |
| `answer-returned-nothing` | it ran and matched nothing | a literal's spelling, a predicate's direction |
| `columns-differ` | the right rows, the wrong projection | the projection rule |
| `duplicates-differ` | the two agree once duplicates are dropped | `DISTINCT`, present or absent |
| `values-differ` | it answered a different question | a better plan |
| `no-query` | the reply held no query | the envelope, or the model |
| `gold-would-not-run` | the corpus's own query fails | nothing on our side: it is the archive |
| `graph-not-on-disk` | the question's graph was not downloaded | the archive, not the arm |

The last two exist so that the archive's gaps are never reported as the arm's errors: on this corpus
130 questions name a predicate their graph does not hold, and folding them into "the model was wrong"
is how a benchmark starts measuring its own download.

Nothing here calls a model. The table costs engine time on an archive the dispatch already has, which
is why it runs inside the job that produced the answers and why its output is committed beside the
ledger instead of left in an artifact.

### 9.16 Which sentence paid for itself

Changing a prompt changes one number, and the number is a net: forty questions fixed and ten broken
reads exactly like thirty fixed and none. The bucket table above says how many questions each
mechanism held *before* a change; a pair of verdict files says whether each question is right *after*
it. Joined on the question index, the difference stops being one number and becomes one per
mechanism:

```bash
tsx eval/text2sparql/ablate.ts \
  --before eval/baseline/spider4sparql-failures.json \
  --after  eval/out/sparql4-arm-verdicts.json \
  --out    eval/out/sparql4-ablation.json
```

It prints one line for the pair and one row per bucket. On the round that added five sentences to the
product's prompt it printed this:

```
ablation: 550 -> 636 correct (+86: 133 fixed, 47 broken), exact McNemar p = 1.04e-10
  answer-returned-nothing          held  126  fixed   55  kept wrong   71
  answer-would-not-run:bare-hash   held   52  fixed   32  kept wrong   20
  columns-differ                   held   78  fixed   24  kept wrong   54
  values-differ                    held   88  fixed   13  kept wrong   75
  row-count-differs                held   69  fixed    9  kept wrong   60
  equal                            held  550  fixed    0  kept wrong  503  broke 47
  graph-unreadable                 held   62  fixed    0  kept wrong    0  unjudged 62
  gold-would-not-run               held    6  fixed    0  kept wrong    0  unjudged 6
  duplicates-differ                held    2  fixed    0  kept wrong    2
  no-query                         held    1  fixed    0  kept wrong    1
```

Three things to read in that output, and each is a reason the tool exists:

- **`broke` only ever appears on the `equal` row.** Every other bucket was already wrong, so a question
  in it cannot get worse; a rule's cost is visible in exactly one place, and a table that spread it
  across buckets would make a net of zero look like two opposite successes.
- **The rows are ordered by what each earned**, not by bucket order, because the question is where the
  money went. A rule aimed at the largest bucket can be the smallest row.
- **`kept wrong` is the honest residue.** A bucket that held 126 questions and fixed 55 did not fail on
  the rest: the 71 are a population that sentence does not reach, and the next sentence is chosen from
  those rather than from the total.
- **`unjudged` is not a zero.** The two archive buckets print `kept wrong 0` beside `unjudged 62` and
  `unjudged 6`: their questions were never scored — a truncated graph, a gold that will not run — and a
  report that read that zero as "they got better" would be flattering itself.

A question that neither file judges — an answer that did not parse, a run that stopped early — is
counted as `unsettled` rather than wrong. That is the same rule as everywhere else in this chapter: a
truncated file must not read as a rule that broke the board.

Nothing here calls a model either. The join is arithmetic over two JSON files, which is why a round
can afford to ask "which sentence paid for itself" as often as it changes a prompt.

### 9.17 A backend is a port, not a package

There are three ways to run a graph statement, and only the third has a driver:

| Shape | Entry | What the host installs |
| --- | --- | --- |
| embedded, shipped adapter | `createCypherEngine` / `createSparqlEngine` (`@agentix-e/nl2charts-node/graph`) | `lbug` / `oxigraph` — optional, loaded with `import()` |
| embedded, your binding | `createCypherEngine({ driver })` | anything with `Database` + `Connection` |
| a server | `cypherHttpPort` / `sparqlHttpPort` (`@agentix-e/nl2charts-node/graph-remote`) | nothing |

`GraphDbPort` and `OntologyDbPort` are the contracts the rest of the pipeline takes, so a store is
usable everywhere an embedded one is — `graphAsk`, the MCP tools, the generator and the golden
cases do not know which of the three they were handed.

```ts
import { cypherHttpPort, sparqlHttpPort } from '@agentix-e/nl2charts-node/graph-remote';

// SPARQL 1.1 Protocol: Fuseki, Blazegraph, GraphDB, Neptune, QLever…
const triples = sparqlHttpPort({
  name: 'fuseki',
  url: 'https://fuseki.example/dataset/query',
  headers: { authorization: `Bearer ${token}` },
  schema: ontologySchema,
});

// Cypher over HTTP: Neo4j, Memgraph, or any service answering {columns, rows}
const graph = cypherHttpPort({ name: 'neo4j', url: 'https://neo4j.example/db/neo4j/tx/commit', schema });
```

Three properties are worth stating because each is a test rather than a promise:

1. **The guard runs before the request.** A refused statement is refused with zero network traffic,
   so `sparqlHttpPort({…}).sparql('DELETE WHERE { ?s ?p ?o }')` rejects with
   `NL2C_E_GUARD_REJECTED` and a transport that was never called. The gate is the same
   `inspectGraphStatement` the embedded engines use, imported rather than re-implemented.
2. **Answers are read by shape, not by server.** `{columns, rows}` and Neo4j's
   `{results:[{columns, data:[{row}]}]}` are both accepted; a backend nobody wrote an adapter for
   works if it answers in either. A server's own error sentence travels as `detail`, because a 400
   from a parser and a 400 from an auth proxy are otherwise the same event.
3. **Nothing product-specific is refused on a server's behalf.** The multi-label refusal is *not*
   applied to a remote port: it exists because the embedded engines read `(:A:B)` as a union, and a
   server that reads it as an intersection would be punished for another engine's bug.

What a remote port does not do: it does not discover your schema. `schema` is an argument, because
a store with four hundred million triples cannot be enumerated and a prompt without a vocabulary
produces queries against names that do not exist. Read it from the store (or from your own
catalogue) and pass it in.

SQL has the same shape without needing a new module: `Engine` is `{id, dialect, streaming, run}`,
`createRunner({ engine })` takes any `Engine`, and the SQL engines under `nl2charts-node` are
adapters over `pg`/`mysql2`/`@duckdb/node-api`/`node:sqlite` — all optional, all loaded on first
call. A database with an HTTP-only API is an `Engine` whose `run` posts a query; the row cap, the
guard, the timeout and the provenance are the runner's, not the driver's.

### 9.18 An answer that came back empty, and the name that caused it

An empty result is the least useful answer a graph can give, and it is often not an answer at all.
A model writing SPARQL against an ontology that publishes class IRIs with a fragment — the usual way
a generated vocabulary is spelled — writes `<http://valuenet/ontop/concert#concert>` for a class the
graph materialised as `<http://valuenet/ontop/concert>`. The statement is grammatical, the engine runs
it, and it matches nothing: no error, no warning, the same empty table a genuinely answerless question
returns.

So before an empty SPARQL answer is returned to you, and before any paid turn is spent on it, the
pipeline looks each name up in the schema the prompt was built from and rewrites the ones the graph
does not hold. Three rules, each refused when it cannot be certain:

- **a class with a fragment it must not have** — `<…/concert#concert>` becomes `<…/concert>` when the
  fragment is the head's own name and the head is a name the schema declares. A real property such as
  `<…/concert#ref-stadium_id>` keeps its `#`.
- **a property under the wrong owner** — `<…/semester#ref-semester_id>` becomes the schema's entry with
  that fragment, and only when exactly one entry has it. Two candidates is ambiguity, and a rule that
  picked one would be inventing the join.
- **a column spelled at table level** — `<…/course_name>` becomes `<…/courses#course_name>` under the
  same uniqueness condition.

The rewrite is applied and then executed. It replaces your answer only if it returns a usable,
non-empty result; if it returns nothing, or the engine refuses it, or the envelope is malformed, you
get the first answer untouched and the turn after it is still available. **It costs no tokens**: it is
a lookup, not a request.

When a rewrite was adopted, the answer says so, because the query on the answer is then one the model
never wrote:

```ts
const answer = await ask('Which stadium hosted each concert?');
if (answer.status === 'OK' && answer.evidence.vocabularyRepair !== undefined) {
  // e.g. [{ from: 'http://valuenet/ontop/concert#concert', to: 'http://valuenet/ontop/concert' }]
  console.log(answer.evidence.query);   // the statement that was actually executed
}
```

Two things this does not do, both by design. It does not resolve a **choice of materialisation**: when
a relationship is written on three tables and the human query picked one, the name is not wrong, it is
elsewhere, and no rewrite can know which side a reference answer chose. And it does not apply to
Cypher, whose definitions are labels and relationship types the schema already fixes — a name the
graph does not hold there is a different failure with a different repair.

## 10. Presenting charts in a host

`@agentix-e/nl2charts-openui` is optional. It draws nothing: it translates the frozen port into
the props a generative-UI host component expects, and refuses a program that names data by value.
Install it only if you are rendering through such a host.

```ts
import { MARK_GROUPS, PRESENT_CONTRACT, compileChart, markGroupsCoverChart } from '@agentix-e/nl2charts-openui';

const chart = compileChart({ question: 'sales by region and month', rows });
// { mark: 'heatmap', decidedBy: 'server', preferredMarkAdopted: false,
//   option: <ECharts option>, props: { queryRef: 'query:…', alt: 'sales by region and month' },
//   numericProps: 0, renderable: true, ir: <ChartIR>, lint: [], support: { supported: true, missing: [] } }

markGroupsCoverChart();          // true: every mark the renderer draws is claimed by one group
```

`compileChart` takes the question and the result rows, not a chart. It calls
`profileRows → recommendChart → toChartIR → lint → supportOf → compileToECharts` in that order and
returns the decision, the option and the record of who decided. A caller that already has a
`ChartIR` wants `compileToECharts` from `@agentix-e/nl2charts-chart` instead — this function is for
the case where nobody has decided yet.

Three rules make it an adapter rather than another renderer:

1. **It decides nothing.** `compileChart` asks `chart` what to draw; the adapter reshapes the
   answer. `MARK_GROUPS` comes from `spec`, so a host pins to one vocabulary instead of a copy.
2. **A model may name data, never write it.** `numericValuesIn` walks an acorn AST and refuses a
   numeric literal inside a data-bearing call (`Nl2Chart("q1", 2154)`), while numbers under
   `encoding` are the data contract and stay allowed.
3. **Nothing imports it.** It is a leaf — `check-layering` fails if a core package imports it —
   so a deployment without a host adapter pays none of its 22,925 B gzip.

### 10.1 Which mark it draws, on somebody else's benchmark

Every number this project has published about mark choice came from its own 1,470-row corpus, and
every cue in the recommender was priced against that corpus. That is the right instrument for "did
this change help" and the wrong one for "is it any good": a table it was fitted to cannot answer the
second question. So the adapter is measured on **nvBench 2.0's dev split** — 750 questions over 92
tables written and normalised by other people, with gold charts drawn by other people — and on the
one part of the answer the adapter decides, the mark.

```bash
node eval/nvbench2/fetch.mjs        # 22 MB: dev.json, test.json, database_csv.zip
pnpm bench:present --split dev      # no model is called; the step costs nothing
```

| arm | how it decides | mark right | refused |
|---|---|---|---|
| `adapter` | `compileChart(question, rows)` | **647 / 750 — 86.3%** | 0 |
| `noRows` | `recommendChart(question, profiles)` | 269 / 750 — 35.9% | 324 (43.2%) |
| `blind` | `recommendChart('', profiles, { rows })` | 194 / 750 — 25.9% | 0 |

Three readings in one table, and each is an ablation of a different thing:

- **`adapter` against `noRows` is one argument.** Until round 296 the adapter passed the profiles and
  not the row count. The recommender cannot infer it — twelve countries and twelve thousand sales
  profile the same — so three admissions that read it were not merely unlikely but unreachable: the
  derived boxplot, a candlestick's sequence, and the counted measure of a table with no measure
  column. 324 questions were answered "no mark can draw this result set"; 83 of them were
  distribution questions that became boxplots, and 240 were tables whose count the recommender could
  not see. Paired: **+378 / −0, McNemar p = 3.3 × 10⁻¹¹⁴.**
- **`adapter` against `blind` is the question's words.** +454 / −1, p = 9.8 × 10⁻¹³⁵. The one loss is
  `"How many records exist for customer identifiers related to address identifiers 5, 12, or 14?"`,
  where `related` fires the correlation cue and the corpus wants a bar; six of the corpus's seven
  uses of that word are heatmap questions, so the cue is right on balance and the sentence is a join
  predicate rather than a request.
- **The 60 refusals are gone, and the rule that produced them was the defect.** They shared one
  shape: every column unique per row, so no dimension to count over. The rule was
  `countMeasure`'s "a count over unique values is a row of equal bars" — and a corpus that draws
  exactly that bar, 60 times, is telling us the rule was a taste rather than a constraint. Worse, it
  was *incoherent*: the same four suppliers plus a `status` column of two values were charted, so
  whether the product could draw depended on an unrelated column happening to repeat. The condition
  is now "an axis with two labels"; a table where every column holds one value is still refused. The
  change was priced on both corpora before it moved — own corpus **664 → 676 of 1,470 (45.17% →
  45.99%), declined 27 → 6** — so this is not a reading bought by spending the fitted corpus. All
  sixty become answers here; 54 hit, and the six misses are four questions whose gold is a heatmap or
  a line over a four-to-fifteen-row entity table (a bar is the honest reading of "how many addresses
  are there in total?") and two pies over fifteen slices, which the twelve-slice ceiling refuses
  whichever rule admits them.

Two limits, stated because a number without them is a claim:

- **Mark-only is a component metric.** It is not comparable with the corpus's F1@3, which also scores
  fields, channels, aggregates and filters. The project's F1@3 on this split is a separate reading in
  `eval/nvbench2`.
- **A table is read to 5,000 rows**, with the *true* row count passed beside them, because the count
  is the one number a cap would otherwise falsify. Four of the 750 questions hit the cap.

The harness refuses to write a number the adapter and the recommender disagree about: the two are one
decision reached twice, and a reading assembled from two decisions describes neither.

### 10.2 Which column it puts on the axis

The mark is the first decision a chart makes and the axis is the second, and the mark reading above
cannot see the second one. The corpus can: every gold chart names its fields, so *is this the axis the
corpus drew* is a question the gold answers without a model.

```bash
pnpm bench:present:axes --split dev    # and --split test
```

| rule | dev | test |
|---|---|---|
| shipped — the one category the question names, else the first (§10.8) | **184 / 261 — 70.5%** | **153 / 218 — 70.2%** |
| rejected — widest column with at most twelve values | 158 / 261 — 60.5% | 118 / 218 — 54.1% |

Only the questions whose **mark already matches** enter the denominator: an axis reading taken over a
chart with the wrong mark compares a bar with a boxplot, and no axis makes that right. The candidate
was the plan's next item — on a table whose first column is a key with one value per row, `dims[0]` is
a column no reader can use as an axis — and 126 of 265 bar questions were shown to change axis under
it. What the change was never priced at is whether it is *right*, and on the corpus's own axes it is
not: of the 147 questions where the two rules disagree on dev, the candidate takes a column a gold drew
21 times and gives one up 47 (**−26**); on test the same exchange reads **+14 / −49**. The candidate is
closed by measurement rather than by intuition, which is the reason this instrument exists and why it
runs in CI beside the mark reading.

For two rounds the table's first dimension stayed as well, at 62.1% of dev and 59.1% of test on the 261
and 215 questions this reading then counted. §10.8 is the rule that replaced it, and it moved the axis
on a *narrower* condition than any of the four rules this table rejected: exactly one column named. The
denominator is 218 on test rather than 215 because this instrument used to take its population from the
*candidate's* vocabulary — nominal and ordinal columns — and so dropped every table whose categories are
all dates, which is exactly a bar of years.

### 10.3 A bar drawn twice in one place

`lint` reports `measure-without-aggregate` for a bar whose measure carries no aggregate. Its premise
used to be exactly that — no aggregate — and on Text2Vis it fired on **786 of 1,969 charts (39.9%)**,
770 of them charts built from result sets that are *already grouped* (`SELECT region, SUM(sales) …
GROUP BY region`): one row per bar, nothing left to fold, and a warning telling the caller their query
had forgotten a step it had taken.

The premise is now the defect rather than a suspicion about it: **two rows draw in the same bar**, on
the same axis and the same series. The same 1,969 charts read **16** (0.8%), and those sixteen are
real overlaps. A grouped bar is not an overlap — the series is the second half of a bar's position,
and the rule reads it as one.

### 10.4 What the chart is made of

The mark reading says which drawing, §10.2 says which column runs along the bottom, and a chart is not
right until its contents are: the columns it groups by, the values it plots, and the fold applied to
them. `pnpm bench:present:channels` reads that against the same corpus, with no model called.

```bash
pnpm bench:present:channels --split dev    # and --split test
```

| reading | dev 563 | test 547 |
|---|---|---|
| **ingredients** — same groupings *and* same values as a gold | **40.3%** | **44.6%** |
| groupings — the same columns grouped by | 53.3% | 54.8% |
| columns — the same value columns, folds dropped | 84.4% | 79.7% |
| values — the same value columns, folds included | 73.0% | 75.0% |
| `x` (cartesian marks) | 67.1% | 68.5% |
| `y` (cartesian marks) | 74.9% | 77.5% |
| `color` (cartesian marks) | 26.3% | 32.1% |

Two populations are **counted apart rather than scored**, and the difference matters to anyone reading
the table. A question whose every gold is a `boxplot` (84 dev, 105 test) is not read at all: the corpus
names the observations and lets the renderer derive the five numbers, this product names the five
numbers, and a set of column names cannot say that two charts agree — scoring it would be scoring a
vocabulary. The pie is in the ingredients reading but not in the by-name one, for the same reason: the
corpus puts a slice's size on `theta` and its category on `color`, this product puts the category on
`theta` and the size on `y`. That is why `theta` has no line of its own — a channel that cannot be hit
is not a measurement.

`columns` and `values` differ by the fold, and the distance between them is what the product's
`askedFold` rule closed in round 301: `the total revenue by region` now carries `aggregate: 'sum'` and
one row per region, `the number of orders by region` carries a count, and `the average price` a mean.
The fold fires on the question's own words — `number of`, `how many`, `total`, `average`,
`distribution` and their Chinese equivalents — and never on a chart whose question asked for none, so a
result set the query already grouped is drawn exactly as it arrived. A total or a mean over one row is
that row, which is why neither needs the rows to repeat; a count is of rows, and the one column it
will not count over is one that already counts (`number_cities`, `num_of_shops`).

### 10.5 A table with two categories is a chart with a legend

A result set of `region, channel, revenue` used to be drawn as one series over every row: the second
category was dropped, and two rows that agreed on the region drew in the same place. That is the same
collision §10.3 names, seen from the other side, and it is the largest single disagreement with the
corpus: 126 of 563 dev questions are grouped by two columns there and by one here.

`toChartIR` now puts the second category on the IR's `series` channel, which both renderers already
read — ECharts as one series per group with a scrollable legend, matplotlib as side-by-side bars or
one line per group. Nothing new was invented for it; the channel existed, the wide-table path already
used it, and the two backends already agreed about what it means.

**The axis does not move.** That is the measurement, not a preference: moving the axis to the category
the question names gained 38 dev questions and lost 45, because a `GROUP BY` writes its key first and
the corpus's charts were drawn from those queries. The second category has no such evidence behind it
— its place in the `SELECT` is arbitrary — so the question's own words are the only evidence there is,
and they are worth 25 gains against 0 losses. When the question names nothing, the table's next column
is the fallback (43 more gains, 12 losses).

A legend is not a pie, so it has its own cap: `maxSeries`, default **20**, priced on the same corpus
(45.6% at ten, 49.6% at sixteen, 49.9% at twenty, 49.6% at thirty, 49.7% unbounded — a plateau from
sixteen to twenty-two, and the test split reads the same shape). A candidate over the cap is not
replaced by a narrower column: the question named that column, or the table put it there, and drawing
a different one is the substitution this layer exists to avoid. Pass `maxSeries` to raise it.

Two things the rule deliberately does **not** do. It does not refuse a count split by a column that
holds one value per row — a chart of ones — because the corpus draws those (28 gained against 1 lost
on dev when the guard was priced). And it does not gate a second category whose cardinality equals the
axis's, though that looked like a duplicate column; the gate cost 38 gains against 4 saved.

### 10.6 One rule decides the second category, in every mark

The pie and the heatmap did not read the question at all. A pie sliced the **widest** column small
enough to slice: over a table of `payment_method_code, customer_name`, "the distribution of customer
names" was drawn as a pie of payment methods. A heatmap used the first two categories the query wrote:
over `fault_log_entry_id, asset_id, fault_description`, "faults by description" got the entry id and
the asset as its two lanes, and the description — the only column the question mentioned — was not on
the chart.

Both now read the same rule the bar's series has used since §10.5: **the column the question names,
else the table's next**. On nvBench 2.0 that is worth 12 dev questions and 21 test ones for the
heatmap's second lane, against none lost on either split, and 8 and 3 for the pie's category, against
1 and 2. The heatmap's gain is the larger one for a structural reason: a second lane has no
competition for its position — the table's next column is arbitrary — while a pie's category competes
with a cap, and the cap wins.

**The cap wins over the name.** Fifteen slices are not a pie, so a column the question names that is
wider than `maxSlices` is not sliced, and the widest column that fits is. This is the one place the
layer prefers the table's shape to the question's words, and it is deliberate: the alternative is a
chart nobody can read, drawn from a column the cap exists to refuse. Letting a named category through
uncapped was priced at +12 / −2 on dev and +7 / −3 on test — four questions better on each split — and
refused on that ground.

**The axis still does not move**, and §10.5's measurement has now been taken four ways. The fourth was
"skip the first column when it holds one value per row", which is what the corpus does: 16 gains
against 22 losses on dev bars, 15 against 14 on test ones — a rule that looks right and disagrees with
itself across splits, like the three before it.

```bash
pnpm bench:present:shapes --split dev     # how far off a chart is, not only whether it is wrong
```

`bench:present:shapes` is the reading behind all of this. It classifies every question by the sizes of
its grouping sets — the corpus's nearest chart against this product's — so "wrong column" and "no
column to put it in" stop being the same number. Dev reads `gold2xours2` 297 questions (160 hit),
`gold1xours1` 174 (125 hit), `gold1xours2` 28, `gold2xours1` 17.

### 10.7 A column's name has two kinds of word in it

`job_title_code` is about job titles. `code` is what the schema calls its shape, and an English
question almost never says it — nvBench 2.0 asks "the number of staff in each job title" and the corpus
groups by `job_title_code`, so a rule that required *every* word of the name missed the column. It was
not rare: of 123 one-column misses in the corpus's two-by-two grouping cell, 109 were a second column
the question never named, and a third of those were one schema suffix away (`time_slot_id` for "time
slot", `product_category_code` for "product category").

So the rule that chooses the second grouping now asks two questions, in this order:

1. does the sentence spell **every** word of the column's name? (`namesColumn`)
2. does it spell every word once a trailing `id`, `code` or `name` is set aside? (`mentionsColumn`)
3. otherwise, the table's next column — the fallback it always had.

**The order is the rule, not a detail.** Asking only the second question gains 27 dev questions and
loses 15, because `customer_id` and `customer_name` both "mention" a question about the customer's name
and then the earlier column wins. Asking exact first and tolerant second gains 26 and loses 1.

What the second question is **not** is the partial match this layer rejected in §10.5. That rule
accepted any subset of a column's words, so `payment_method_code` answered yes to a question about
payments. This one drops three declared schema words and still requires every other one: "the total
payments by region" names `payment_method_code` under neither rule. There is still no synonym table —
"nation" does not name `country` — because a dictionary of English fitted to one corpus is a rule that
cannot be argued with.

The three suffixes were priced as a set on both splits. `id`, `code` and `name` give dev 325 / test 323
groupings; `id` and `code` 322 / 321; adding `type` 322 / 320; adding `type`, `description`, `desc` and
`category` 323 / 319. The wider lists lose because those words are substantive in a question: "the
distribution by type" names `..._type` and means it.

| reading | round 303 | now |
|---|---|---|
| groupings | 53.3% / 54.8% | **57.7% / 59.0%** |
| ingredients | 40.3% / 44.6% | **44.4% / 48.6%** |
| `y` (the heatmap's second lane) | 74.9% / 77.5% | **78.1% / 78.9%** |

```bash
pnpm bench:present:seconds --split dev    # which column was swapped, not only that one was
```

`bench:present:seconds` is the census behind the change. It takes every miss whose two grouping sets
are the same size and differ by one column and reads the corpus's differing column in the tiers above,
plus `undrawable` for a column the product cannot group by at all. Dev reads 146 one column apart:
`exact` 22, `suffix` 31, `unnamed` 93 — so 53 of the 146 are columns these two questions *can* name and
still did not get, which is the next round's question, and 93 are the ones that need a dictionary and
are not getting one.

### 10.8 Which column a bar runs along

A bar or a line puts a category on `x`. That category is **the one the question names, when it names
exactly one**, and otherwise the table's first category:

```ts
toChartIR('the number of units for each product', rows, { mark: 'bar' });
// x = product_id, series = shipment_id   — the question named `product`, so it takes the axis
toChartIR('the number of units shipped', rows, { mark: 'bar' });
// x = shipment_id                        — no column named, so the table's order decides
toChartIR('the number of units for each product and warehouse', rows, { mark: 'bar' });
// x = shipment_id                        — two columns named is not a choice
```

The quantifier is the rule, not a detail. A result set whose first column is a key holds one value per
row, and that key is often not what the question is about — but a `GROUP BY` writes its key first, and
statements are what a chart is drawn from, so the column order is evidence. It stays the deciding
evidence on 206 of the 261 bar and line questions in nvBench 2.0's dev split, where the sentence names
no category or several. Only when the sentence points at exactly one column does it outrank the table.

Three details worth knowing:

- **Naming is two tiers**, the same ones §10.7 describes: every word of the column's name, then every
  word once a trailing `id`, `code` or `name` is set aside. Asking only the stricter tier is worth five
  fewer questions on dev and four fewer on test.
- **A line keeps its timeline.** A line's axis is its ordered column (a date, a month) before the
  question is read at all: an axis that does not carry its own order cannot carry a trend.
- **A heatmap's lanes do not move.** Its two lanes are one decision and its second lane already reads
  the question, so the first lane stays the table's first category. A pie's category is the cap's
  business (§10.5).

The reading is `pnpm bench:present:axes`: `x` agrees with the corpus on 72.4% of dev and 75.1% of test
questions, against 67.1% and 68.5% before the rule.

### 10.9 A pie of fifteen slices is a bar, and what that costs

`maxSlices` (default 12) is an **admission condition**, not a drawing style. A category with more than
twelve values is not admitted to the pie, so the layer draws the widest column that fits, and on a
table with no second column it draws a bar. This is deliberate and it is priced:

```ts
toChartIR('what share does each label hold', rows, { mark: 'pie' });
// 15 labels: the pie is refused; the bar is drawn
toChartIR('what share does each label hold', rows, { mark: 'pie', maxSlices: 15 });
// the caller who knows its reader can say 15, and gets the pie
```

`pnpm bench:present:overflow` prints the receipt for the default. On nvBench 2.0's dev split, 45 of
165 arc golds are wider than twelve slices; **29** of those 45 are answered with a pie through a
*narrower* column (the mark matches, the content does not), **12** with a bar and **4** with a
boxplot. Raising the cap to 18 buys six dev questions and twelve test ones, all `bar`→`arc`, and
costs a pie of up to eighteen slices — the contract, at the price the contract charges.

Two things to take from the reading:

- **A capped question is not a refusal.** The product answers something on every one of them; the
  ceiling decides which chart, not whether there is one.
- **A mark match is not a chart match.** The 29 pies through narrower columns are why the mark
  reading (§10.1) is labelled a component metric and why the grouping readings exist beside it.

## 11. Configuration reference

| Option | Where | Default | Meaning |
|---|---|---|---|
| `maxSeries` | `toChartIR` / `recommendChart` | `20` | groups the second channel may name before one series is drawn |
| `maxSlices` | `toChartIR` / `recommendChart` | `12` | slices a pie or funnel may carry before the widest drawable category is sliced instead |
| `maxRows` | `createRunner` | `10000` | row cap before `truncated` |
| `timeoutMs` | `createRunner` | none | query deadline |
| `policy` | `createRunner` | `DEFAULT_POLICY` | guard rule set |
| `onSpan` | `createRunner` | none | legacy per-execution span sink (never throws into the query) |
| `observability` | `createRunner` / `createPipeline` / `createGraphAsk` / `createGraphLlmGenerator` / `createHttpProvider`; MCP `AskOptions` / `GraphToolOptions` | none | real-time stage events, failure callbacks and metrics collector (guide 77) |
| `onTraceStart` | `createPipeline` | none | called once per `ask` with `{ traceId, question, schema }` after the trace opens; isolated (guide 78) |
| `recallOnFailure` | `createPipeline` | none | called on a failed, repairable attempt; a non-empty returned block is appended to the repair turn, empty/absent/throwing leaves it byte-identical (guide 78) |
| `knowledge` | `PromptOptions` / `buildSqlPrompt` | none | static `Recalled knowledge:` block placed after the data hints and above the question; whitespace adds no heading |
| `maxRepairs` | `createPipeline` | `3` | diagnose-and-retry turns |
| `topK` | `createPipeline` | `12` | candidates considered |
| `temperature` | `createPipeline` / `explore` | `0` | `undefined` = default zero; `null` = omit the field |
| `maxSteps` | `explore` | required | hard loop ceiling |

`limit` and `signal` can be passed per `runner.sql(text, { limit, signal })` call.

### Observability: stages, failures and metrics

Every entry point that can call a model or an engine — `createRunner`, `createPipeline`,
`createGraphAsk`, `createGraphLlmGenerator`, `createHttpProvider`, and the MCP
`AskOptions`/`GraphToolOptions` forwarders — accepts an `observability` option with two callbacks:

- `onEvent(event)` receives `StageEvent` (`phase: 'start' | 'end'` for each of the 15 named stages),
  `LlmCallEvent` (one per provider call, with purpose, chars/images and reported usage) and
  `TransportEvent` (one per HTTP attempt, with retry/terminal flags).
- `onFailure(failure)` receives every failed stage attempt as a `FailureEvent` carrying `stage`,
  `failureClass` (one of the 10 closed `FAILURE_CLASSES`), `errorCode`, `attempt` and `terminal`.
  `terminal: false` marks an attempt the repair loop recovered from; `terminal: true` marks the
  failure that ended the operation.

Both callbacks are isolated: a throwing handler is swallowed and never changes a query's result or
error. `createMetricsCollector()` from `@agentix-e/nl2charts-spec` folds the same event stream into
an immutable snapshot of stage counters/durations, LLM calls/tokens by purpose, transport retries
and failures by class, code and stage. The v2 telemetry contract adds W3C trace-context
propagation (`traceparent`/`tracestate`), host `dimensions`, validation and callback-error events,
grouped metrics and opt-in log records. The detailed user guide, with examples and the full event
and metrics tables, is [guide 77](guide/77-observability-metrics-and-callbacks.md); OpenTelemetry
mapping, host dimensions and structured logs are in
[guide 81](guide/81-observability-otel-and-dimensions.md), and pipeline node callbacks plus the two
prompt seams are in [guide 82](guide/82-pipeline-node-callbacks.md). The older `RunnerConfig.onSpan`
remains supported and receives its one-event-per-execution `SpanEvent` as before.

### Host-side memory connector fixture (not shipped)

`nl2charts` ships no memory-product connector. The product exposes only the generic host hooks
the observability stream and the repair turn offer (`PipelineOptions.observability`,
`PipelineOptions.onTraceStart`, `PipelineOptions.recallOnFailure`, `PromptOptions.knowledge`
and `AskResult.traceId`). The repository carries a **host-side fixture**,
`test/fixtures/microglia/bridge.ts`, that shows how a host turns those hooks into a memory
flywheel's lifecycle and injects recalled knowledge only where it helps:

```ts
// Host-side fixture — copied into the host repository, not exported by any package.
import { createMicrogliaBridge } from './fixtures/microglia/bridge.js';
import { createMicrogliaPromptCallbacks } from './fixtures/microglia/recall.js';
import { createPipeline } from '@agentix-e/nl2charts-ai';

const bridge = createMicrogliaBridge({ microglia, task: 'query', scopeOf: ({ schemaDigest }) => ({ schemaDigest }) });
const pipeline = createPipeline({
  provider,
  // Either the legacy hooks or the v2 callbacks drive the same lifecycle.
  callbacks: { ...bridge.callbacks, ...createMicrogliaPromptCallbacks(bridge) },
});
const answer = await pipeline.ask({ question, schema });
// With callbacks the accepted result is archived by observe.result; record() remains for the legacy path.
```

One `ask` (trace) opens one microglia task; each generation attempt is one run. Failed,
repairable attempts are closed with `outcome(false, failureClass, …)`; a terminal failure
abandons the task with `reasonCode = failureClass`; `record()` completes the accepted run and
accepts the task. `edit`/`rate`/`clarify`/`abstain`/`outcome` record feedback against that
accepted run, serialised per trace and drained by `bridge.flush()`. `recallOnFailure` keys
`microglia.recall()` on the failure class (`scope.reasonCode`), caches the pack for the next
attempt, and returns `undefined` for an empty pack so the repair prompt stays byte-identical.
The fixture imports no part of microglia (`MicrogliaHost` is a structural contract), teaches it
no SQL or chart vocabulary, and isolates every host callback. Its compatibility and callback
consistency tests run against the real 1.0.0 package pinned at commit `d7b1744` in the CI gate
suite; microglia is linked from source until its first npm release. No published package
imports the fixture or microglia. The full contract, lifecycle table, guarantees and the
pre-registered live-pairing targets are in [guide 78](guide/78-microglia-connector.md).

## 12. MCP, the server, validation and contract tests

The toolkit ships a process as well as libraries. One command opens a database, builds a runner
and serves the toolkit over the Model Context Protocol on stdio:

```bash
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb
```

`--db` takes a `.duckdb`/`.ddb` file, a `.sqlite`/`.db`/`.sqlite3` file, `:memory:`, a
`postgres://` or a `mysql://` URL; anything else is refused before a connection is opened. Every
target except `:memory:` is opened read-only. The server lists the tools it can answer for that
database — `run_sql`, `engine_info`, `query_metric`, `explain_metric`, `describe_model`,
`explain_mark`, `explain_lint_rule` — and adds `ask_question` only when you name a model
(`--llm <base-url> --model <name>`; the key comes from the environment, never a flag). The
schema `ask_question` works against is read from the database catalog at startup, so the client
does not send one. Exit codes: `0` when the stream ends, `2` for a command line it cannot
honour, `1` for a failure. The full engine table, a worked session and the exit-code contract
are in [running the server](guide/75-running-the-server.md).

- **MCP as a library**: `attachStreams(server, input, write)` exposes the same tools over any
  newline-delimited JSON-RPC stream you already own.
- **Validation**: `validateModel(model)` returns `Diagnostic[]` for a model document.
- **Contract tests**: `runContractSuite(runner, cases)` from `devkit` runs golden cases
  against any runner.
- **Observability**: every entry point accepts `observability` (see § 11) and MCP callers can
  pass it through `AskOptions`/`GraphToolOptions`; [guide 77](guide/77-observability-metrics-and-callbacks.md)
  has the event and metrics tables.

## 13. Troubleshooting

### `NL2C_E_GUARD_REJECTED`
The statement was banned by the guard before execution. Fix the **statement** (remove the
disallowed construct); do not change the engine.

### `NL2C_E_ENGINE_FAILED` with a `shape:` reason
The reply was not a statement — the model wrote prose or a fenced block the reader could
not parse. Fix the **prompt or format profile**, not the SQL.

### The gate refused a statement you believe is a read
`NL2C_E_GUARD_REJECTED` names the reason. `banned-keyword` prints the word it matched, so
`ex:delete` in a prefixed name is not the cause — check for a bare `CREATE`, `SET`, `DETACH` or
`INSERT` in statement position. `unclassified-statement` means the head is not `SELECT`, `ASK`,
`CONSTRUCT`, `DESCRIBE` (SPARQL) or `MATCH`, `OPTIONAL`, `UNWIND`, `WITH`, `RETURN` (Cypher):
`EXPLAIN`, `PROFILE` and `CALL` are refused on purpose. The guard never rewrites; fix the
statement.

### Engine refused a valid-looking statement
Dialect mismatch. Check the connector's promised dialect with `connectorFor` and normalize
spellings (`<>`, casts) before execution — see [guide 12](guide/12-connectors.md).

### Integration suites skipped locally
PostgreSQL/MySQL coverage suites are gated on `PG_TEST_URL` / `MYSQL_TEST_URL`. Start the
local services with the repository's `db:up` script and export the URLs CI uses, or the
coverage gate will report a partial run.

### An accuracy number changed between two runs
Repeated arms on this corpus move by up to ±6.2pp. Read paired, within-run differences
and the resolution stated in [benchmarks.md](benchmarks.md) before attributing a delta
to a mechanism.

## 14. Further reading

- [Concepts](guide/01-concepts.md) · [Installation](guide/02-installation.md) ·
  [Production checklist](guide/07-production.md) · [Architecture](architecture.md)
- [Benchmarks and ablations](benchmarks.md) · [What a reading costs](cost.md) ·
  [Glossary](glossary.md)
- [DPC candidate selection](guide/59-dpc-dual-paradigm.md) ·
  [APEX agentic exploration](guide/60-apex-exploration.md) ·
  [Producing DPC/APEX artifacts](guide/61-dpc-apex-producer.md)
- [Running the server](guide/75-running-the-server.md) ·
  [Host integration contract](guide/76-host-integration-contract.md) ·
  [Observability: metrics and callbacks](guide/77-observability-metrics-and-callbacks.md) ·
  [OpenTelemetry, dimensions and logs](guide/81-observability-otel-and-dimensions.md) ·
  [Pipeline node callbacks](guide/82-pipeline-node-callbacks.md) ·
  [Microglia connector](guide/78-microglia-connector.md) ·
  [Sessions over MCP and the CLI, and optional host memory](guide/79-sessions-and-host-memory.md) ·
  [One model, three targets](guide/80-one-model-three-targets.md)
