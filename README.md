# nl2charts

TypeScript toolkit that turns **rows into charts** and **questions into guarded SQL**.

Two rules shape the whole design:

1. **The runtime does not need a model.** `core` executes SQL and returns rows. Natural language lives in a separate package (`ai`) that you install only if you want it.
2. **Every statement passes a lexical guard.** The guard refuses what it cannot classify instead of rewriting it. Read-only is enforced before the engine sees the query. The refusal names what it refused: a statement the guard bans is `NL2C_E_GUARD_REJECTED`, and a reply that was never a statement is a `shape:` failure on `NL2C_E_ENGINE_FAILED` — two failures with opposite fixes, which is why they are not one code (see [concepts](docs/guide/01-concepts.md#unsafe-statement-and-no-statement-are-different-answers)).

> **Status: 1.1.1.** Eleven packages, a four-stage metric compiler, four engines with real integration tests (DuckDB, SQLite, PostgreSQL — plus MySQL), SPARQL 1.1 and embedded Cypher behind the same `Engine` shape, 22 chart types with a structural regression baseline, an MCP surface that speaks metrics *and* graph questions, a leaf adapter that projects the contracts onto a generative-UI host, and gates for coverage, layering, API drift, bundle size, credentials and benchmark regression.
>
> **What is a product number.** Every arm below that reads the dataset's per-question hint is marked
> `with the dataset's per-question hint`, and no such arm is a deployment number: the hint is
> supplied by the benchmark and absent from any real schema. The arms a product can run are the
> ones built from table and column names, from definitions attached to columns, and from curated
> notes. The guard is the other thing a deployment needs and a benchmark cannot score:
> `pnpm bench:guard` puts 29 attacks through the gate — **0.0% ASR, 0 of 10 legitimate questions
> refused, 100% utility**, against **69.0%** for the same corpus with no gate at all.
>
> Accuracy is measured on **BIRD Mini-Dev** — 496 of the file's 498 questions (500 rows, since 137 and 138 each appear twice), the two whose gold statements will not run named in [docs/benchmarks.md](docs/benchmarks.md); on the 1,534-question dev split, the one leaderboards report, the same three arms score **42.2% / 60.6–61.0% / 61.4–61.5%** over two runs (1,532 scorable), and **63.0%** when three prompt styles and a selector replace the single sample — one model, one sample per case: **35.7% from table and column names**, **45.0% once definitions are attached to the columns**, **57.4% with the dataset's per-question hint**, against **59.2%** for 798 curated column notes plus the same hint, a 1.8pp gap and therefore not separable. The apparent movement came from *placement*, not content — the identical sentences score 41.4% as a block appended to the schema and 45.0% attached to their columns — but it does not survive being measured the right way: inside nine single runs those two arms are **19 against 13**, **18 against 17**, **15 against 18**, **19 against 13**, **17 against 15**, **16 against 14**, **25 against 14**, **18 against 16** and **22 against 18**, pooled 0.67pp apart (± 0.77) with no reading significant, so the 3.6pp was a difference between two runs, not between two placements. Nothing borrowed from the state of the art moved the ceiling: retrieval from BIRD's training split (+1.2pp), the same neighbours as worked examples (−0.2pp), value grounding on 45,444 stored values (+0.8pp) and a model choosing among three samples of one prompt (+0.7pp on 1,532 dev questions, p=0.28) all stayed inside the noise a repeated arm measures — 0.2 to 1.2pp across six runs. What did move is where the candidates come from: three *different* prompts and a selector, four calls per question, is **+2.4pp** over the single sample on the dev split (23 won / 60 lost, p=0.0001) and the best number here; two prompts alone are not (61.8%). The selector loses 2.6pp of what its candidate set contains, which is where the next work is. **Diagnosed repair** is the one mechanism with a measured effect, and it is bounded by how often a model writes invalid SQL: on `deepseek-chat` only 2.4% of first statements fail, so three diagnosed retries are unresolvable at 498 questions (+0.4pp, p=0.69); on `glm-4-flash`, where 36.5% fail, the same loop is worth **+6.4pp** (16 cases won, 0 lost, p<0.0001) for 0.63 extra calls per question — measured twice with identical results, which is the only mechanism here that has cleared the two-run adoption rule. Most of that gain is the engine's message itself: the same three retries carrying the raw error alone reach 35.3% (+5.2pp), and the classification, schema candidate and caret add **+1.2pp** (3 won / 6 lost, p=0.51) — real enough to keep as the default, too small to claim at 250 cases. Curated notes on the same columns are not separated from generated ones on the dev split (+0.07pp, 65:66, p = 1.0 on 1,532 questions, and +0.91pp, 75:61, p = 0.26 in a second dev run) and are +3.00pp ± 0.91 on Mini-Dev over nine pooled runs, every one of them positive — a 2.1pp disagreement between a split and its own subset, 2.4 standard errors wide, in which the smaller number is the one about the population a leaderboard means; raising coverage from 37% to 92% changed nothing, a model-written dictionary moved nothing, a reading of the question written before the SQL changed exactly zero cases, and three-sample voting lost 0.6pp (p=0.69) at 91% self-agreement. Those floors are enforced: `pnpm gate:bird` fails the workflow when an arm falls more than 4pp below the recent minimum, when an arm the baseline expects is missing, when an arm's block was empty, when a repair arm never repairs, or when the funnel's three buckets do not sum to the sample. A 32-case adversarial set scores 81.2% and shows column metadata *costs* 6–9pp on window and ratio shapes while attached definitions cost nothing. Two re-measurements (runs `42482353883` and `42491745712`, November 2026) reproduced the no-hint arms and killed the placement gain: `synth-definitions` **41.5%** and **40.9%**, `inline-definitions` **40.3%** and **40.7%**, and paired inside the second run **18 against 17, p = 1.0000**. Both runs asked for `deepseek-chat` and all 6,448 of their answers came back named `deepseek-flash`, so the base that answered is now recorded per arm and pinned in the baseline, and the weights behind that name are read behaviourally — three fixed questions asked twice at temperature zero and hashed into `baseFingerprint`, pinned per split and checked by `gate:bird`, so a run whose base answers its probes differently fails instead of being pooled with the others. The two runs also measured what a re-run moves on its own: the unchanged `select` arm read **56.05%** and **58.06%** — 26 of 496 cases changed verdict (18 up, 8 down, p = 0.076) — which puts the resolution of a comparison between two runs at **±6.2pp**. Every mechanism claim above is a paired reading taken inside one run for that reason — and a paired
reading is not automatically a result either: the selector's +2.82pp (22 against 8) read 13 against 13
and then 19 against 18 in the next two runs on identical inputs, and three readings pool to +1.01pp ± 1.26
— a pool that clears zero on one run and not on three, which is `one-run-only`. Over nine readings it is
**+1.54pp ± 0.72**, Q p = 0.583, and the label is `established` (Mini-Dev). The dev split reads the
same pair at −0.13pp ± 1.12 (37 won, 39 lost), so the label is a property of the corpus it was measured
on and not of the selector. See [docs/benchmarks.md](docs/benchmarks.md) for exactly what
these numbers do and do not mean.

## What works today

| Capability | Package | Example |
| --- | --- | --- |
| Contract types + JSON Schema | `@agentix-e/nl2charts-spec` | `parseChartIR(input)` |
| Guarded SQL execution | `@agentix-e/nl2charts-core` | `createRunner({ engine }).sql('select 1')` |
| Native DuckDB, file cache | `@agentix-e/nl2charts-node` | `createDuckDbEngine()` |
| Profiling, lint, ECharts option | `@agentix-e/nl2charts-chart` | `compileToECharts(ir)` |
| Drawability check per mark, with reasons | `@agentix-e/nl2charts-chart` | `supportOf(ir)` |
| Question-aware chart choice, zero model | `@agentix-e/nl2charts-chart` | `recommendChart(question, profiles)` |
| Optional LLM chart advisor (opt-in, any provider) | `@agentix-e/nl2charts-chart` / `-ai` | `assistedChartIR(q, rows, { advisor: createChartAdvisor(provider) })` |
| Question-conditioned chart constraint, zero model | `@agentix-e/nl2charts-chart` | `applyChartConstraints(draft, question, types)` |
| Prompting, schema linking, repair loop | `@agentix-e/nl2charts-ai` | `createPipeline({ provider }).ask(...)` |
| Metric compiler (Plan→Optimize→Lower→Render) | `@agentix-e/nl2charts-core/semantic` | `compileQuery({ metrics: ['revenue'] }, model)` |
| Query a SQLite file | `@agentix-e/nl2charts-node` | `createSqliteEngine({ path })` |
| Model validation | `@agentix-e/nl2charts-studio` | `validateModel(doc)` |
| MCP tools over stdio | `@agentix-e/nl2charts-mcp` | `attachStreams(server, input, write)` |
| A running server, not just the library | `@agentix-e/nl2charts-cli` | `npx @agentix-e/nl2charts-cli mcp --db sales.duckdb` |
| Contract tests and golden cases | `@agentix-e/nl2charts-devkit` | `runContractSuite(runner, cases)` |
| SPARQL 1.1 and Cypher engines | `@agentix-e/nl2charts-node/graph` | `createSparqlEngine({ data })`, `createCypherEngine(fixture)` |
| Question to graph query, one `ask()` | `@agentix-e/nl2charts-ai/graph` | `createGraphAsk({ ports }).ask('list city name, population and area')` |
| Generative-UI host projection | `@agentix-e/nl2charts-openui` | `compileChart(ir, question)`, `PRESENT_CONTRACT` |
| OpenTelemetry traces, metrics and logs | `@agentix-e/nl2charts-otel` | `createOtelTelemetry({ tracer, meter, logger })` |

## Quick start: run it as a server

The libraries below are the product. This is the process:

```bash
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb
```

It speaks the Model Context Protocol over stdio — newline-delimited JSON-RPC in, responses out — so
any MCP client can launch it. `--db` takes a `.duckdb`/`.ddb` file, a `.sqlite`/`.db` file,
`:memory:`, a `postgres://` or a `mysql://` URL, and refuses anything else instead of guessing. The
tools it lists are the ones it can answer for that database: `run_sql`, `engine_info`,
`query_metric`, `explain_metric`, `describe_model`, plus `explain_mark` and `explain_lint_rule` from the knowledge
layer — and `ask_question`, the capability the project is named for, once you name a model:

```bash
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb \
  --llm https://api.deepseek.com/v1 --model deepseek-chat
```

The schema that question is asked against is read out of the database at startup — four dialects, four
catalog statements — so the client does not have to send a schema it would need to have known already.
A server given no `--llm` lists six tools rather than advertising a seventh it cannot answer.

See [Running it](docs/guide/75-running-the-server.md) for the four engines, the catalog, the exit
codes, and why a capability with no entry point was the gap this package closed.

## Quick start: a question to a graph answer

```ts
import { createCypherEngine, cypherSchemaOf, envelopeOf } from '@agentix-e/nl2charts-node/graph';
import { createGraphAsk } from '@agentix-e/nl2charts-ai/graph';

const fixture = {
  nodes: [{ id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154, area: 16410 } }],
  edges: [],
};
const engine = await createCypherEngine(fixture);
const ask = createGraphAsk({
  ports: [{ name: 'cities', schema: cypherSchemaOf(fixture), cypher: async (q) => envelopeOf(await engine.run(q)) }],
});

const answer = await ask.ask('list city name, population and area');
// answer.status === 'OK', answer.kind === 'TABLE', answer.text names the two dimensions
```

The kind comes from the observed result, not from the plan; a question the schema cannot name
is a refusal with a code, never a guess. See [docs/USAGE.md § 9](docs/USAGE.md#9-graph-queries-sparql-and-cypher).

### Running the combination the benchmark measured

The rule path above calls no model. The generative path does, and the switches it runs are the ones a
pooled reading decided — not the library's defaults:

```ts
import { createGraphAsk } from '@agentix-e/nl2charts-ai/graph';
import { createGraphLlmGenerator, shippedGraphOptions } from '@agentix-e/nl2charts-ai';

const shipped = shippedGraphOptions();   // the thirteen switches the promoted arm resolves to
const ask = createGraphAsk({
  ports,
  delegate: createGraphLlmGenerator({
    ...shipped,                    // generator switches; `emptyRetry` and `arrowProbe` are ignored here
    provider,                      // your key, your model
    valueOwners: () => owners,     // the store index; `GRAPH_RECIPE.linkValues` says it is needed
  }),
  emptyRetry: shipped.emptyRetry,  // the empty-result turn: the asker's, not the generator's
  arrowProbe: shipped.arrowProbe,  // the deterministic arrow reversal before that turn
});
```

`GRAPH_RECIPE` names the arm and the two coordinates of its prompt (`shots`, `maskedExamples`), and
`test/graph-recipe-parity.test.ts` keeps it identical to the ledger a promotion writes. It carries
`emptyRetry: 'diagnosed'` and `arrowProbe: true` because round 364 measured that combination at
84.24% against 80.88% (1,978 of 2,348; 151 won, 72 lost, exact McNemar p = 1.31e-7), and
`clauseNormaliser: true` because round 390 replayed the deterministic clause rewrites over the
frozen statements with zero model calls and measured **85.90% against 84.24%** (2,017 of 2,348;
44 won, 5 lost, net +39, exact McNemar p = 7.60e-9) on all three columns before the gate promoted
the new arm. See [guide 66](docs/guide/66-shipping-the-measured-combination.md).

## Quick start: rows to SVG

```ts
import { enumerateCandidates, lint, profileRows, compileToECharts } from '@agentix-e/nl2charts-chart';
import * as echarts from 'echarts';

const rows = [
  { month: '2026-01-01', revenue: 120 },
  { month: '2026-02-01', revenue: 150 },
];

const profiles = profileRows(rows);
const [best] = enumerateCandidates(profiles);           // { mark: 'line', ... }
const ir = {
  version: '3.0',
  mark: best.mark,
  encoding: {
    x: { field: 'month', type: 'temporal' },
    y: { field: 'revenue', type: 'quantitative', aggregate: 'sum' },
  },
  data: rows,
  title: 'Revenue by month',
  alt: 'Revenue rises from 120 in January to 150 in February.',
};

const issues = lint(ir);                                 // 14 rules, errors block rendering
const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 640, height: 400 });
chart.setOption(compileToECharts(ir));
const svg = chart.renderToSVGString();
```

A draft chart produced by a model can be repaired in place without another call: `applyChartConstraints(draft, question, types)` applies the shipped closed-form constraints (currently `count-group-color`, which adds the question-named grouping column a bar count chart left out) and returns `{ chart, applied }`.

## Quick start: guarded SQL

```ts
import { createRunner } from '@agentix-e/nl2charts-core';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';

const engine = await createDuckDbEngine();               // in-memory DuckDB
const runner = createRunner({ engine, maxRows: 1_000 });

const result = await runner.sql('select region, sum(amount) as total from orders group by 1');
// result.rows are normalized: bigint -> number|string, DECIMAL -> exact string, DATE -> 'YYYY-MM-DD'
// result.provenance === { path: 'sql', chart: false }

await runner.sql('drop table orders');                   // throws NL2C_E_GUARD_REJECTED
```

## Quick start: question to SQL

```ts
import { createHttpProvider, createPipeline } from '@agentix-e/nl2charts-ai';

const provider = createHttpProvider({ baseUrl: '/api/llm', model: 'your-model' });
const pipeline = createPipeline({ provider });

const { sql, linked } = await pipeline.ask({
  question: 'revenue by region',
  schema: [{
    table: 'orders',
    columns: [
      { name: 'region', type: 'VARCHAR', samples: ['north', 'south'] },
      { name: 'amount', type: 'DECIMAL', aliases: ['revenue', 'sales'] },
    ],
  }],
});
```

The pipeline validates every candidate with the same guard the runner uses, so a model cannot "repair" a query by dropping a table.

## Quick start: metrics to SQL

```ts
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';

const compiled = compileQuery({ metrics: ['aov'], dimensions: ['region'] }, model);
const result = await runner.sql(compiled.sql);
// aov is sum(revenue) / count(orders), not avg(unit price)
```

The compiler plans a DAG, optimizes it, lowers it to CTEs and renders SQL. Metrics
declare their native grain, so a measure is aggregated **before** any join: in the
benchmark fixture a hand-written join inflates revenue **3.00x**, while the
compiled query matches the gold result on 200/200 generated queries.

## Build from source

```bash
corepack enable
pnpm install
pnpm build
pnpm verify        # typecheck, build, tests with coverage, all gates, benchmark
```

Node 20.19+ (Node 22 is what CI uses). Eleven packages share version `1.1.1` under `@agentix-e`
(Apache-2.0, OIDC trusted publishing with provenance); all eleven — including
`@agentix-e/nl2charts-otel` — are published on npm at `1.1.1`; `npx @agentix-e/nl2charts-cli ...`
runs the published binary, and `pnpm add @agentix-e/nl2charts-core` installs a library without a clone.

### Running every gate locally

`pnpm gate:all` is the same set of checks the `quality` job runs, and a test keeps the two
lists equal (`tools/check-gate-parity.mjs`) — an aggregate that silently covers less than CI
is worse than no aggregate, because it replaces the habit of checking.

Thirty-three tests need real database servers — 29 in the two connector integration suites, and
four more in `test/leak-audit.test.ts` and `test/runbooks.test.ts`. Without `PG_TEST_URL` and
`MYSQL_TEST_URL` they skip, which is not a failure but is not a reading either: on the same tree
`packages/node` measures 83.74% of statements against 99.62% with the servers up, and the coverage
gate goes red on the difference. `pnpm db:probe` says which server answers and exits 1 when one
does not; `pnpm db:up` starts it and prints the two exports:

```bash
pnpm db:up
export PG_TEST_URL='postgres://postgres:postgres@127.0.0.1:5432/nl2charts_test'
export MYSQL_TEST_URL='mysql://analyst:s3cret@127.0.0.1:3306/nl2charts_test'
pnpm gate:all
```

## Quality gates

Every push runs the same gates locally and in CI:

| Gate | Rule |
| --- | --- |
| Coverage | ≥95% statements, branches, functions and lines **per package** |
| Layering | 11 packages, no forbidden dependency edge, `devkit` is never a production dependency, nothing imports `openui` or `otel` |
| Platform | `core`'s browser graph contains no `node:`, driver or `ai` import; declarations leak no driver types (PLT1–PLT7, with 7 mutation tests) |
| API surface | An export that disappears fails the build (1311 symbols snapshotted) |
| Gate parity | `gate:all` runs every check command the quality job runs, expanded through the scripts |
| Configuration | Seventeen levers in five groups, each read by a named consumer and documented once; a lever no package reads fails, and a path a package reads that the table does not declare fails (`pnpm gate:config`, 9 tampered tables refused) |
| Knowledge layer | The three closed sets — 22 series types, 15 lint rules, 15 error codes — rendered into `docs/knowledge/` from the tables that own them; a hand edit, a stale row, a count that disagrees or a page no table generates fails (`pnpm gate:knowledge`, 10 tampered renders refused) |
| Budgets | gzip size ceilings per package |
| Benchmark | Oracle must score 100%, empty predictor 0%, or the run fails |
| Documented commands | Every `pnpm <script>` in this README or under `docs/` is a script in `package.json` |
| Published tables | The paired-reading tables in [benchmarks.md](docs/benchmarks.md) are derived from `eval/baseline/readings.json`, never typed |
| Promoted prompts | A recipe reaches the product only through `bench:bird:ship`: significant, at least 1pp better, and `5 × extra cost` points better at the token price it is billed on. `gate:shipment` fails when the ledger's fold and `SHIPPED_SQL` disagree, and when its four tampered ledgers are accepted |
| What a reading costs | Every judge artifact carries `bill: {yuan, savedYuan}` and `cached`, priced from a table that names its source and the day it was read; `pnpm bench:bill <artifact>` prints it |

## Documentation

- [Usage documentation](docs/USAGE.md) — the complete, structured guide: install, first chart, guarded query, natural language, DPC/APEX selection, semantic layer, connectors, API reference, troubleshooting
- [Concepts](docs/guide/01-concepts.md) — the mental model in ten minutes
- [Installation](docs/guide/02-installation.md)
- [Your first chart](docs/guide/03-first-chart.md)
- [Your first query](docs/guide/04-first-query.md)
- [Natural language](docs/guide/05-natural-language.md)
- [Semantic layer validation](docs/guide/06-semantic-layer.md)
- [Compiling metrics to SQL](docs/guide/08-semantic-compiler.md)
- [Query a SQLite database](docs/guide/09-sqlite.md)
- [Give the model definitions, not just schema](docs/guide/10-evidence.md)
- [Infer semantics from the schema](docs/guide/11-semantics.md)
- [Connectors: what is promised per engine](docs/guide/12-connectors.md)
- [Embeddings: inject any `/v1/embeddings` provider](docs/guide/13-embeddings.md)
- [Semantic value retrieval: resolve a value that is not spelled verbatim](docs/guide/14-semantic-value-retrieval.md)
- [Pairing evidence: turn a difference into an auditable reading](docs/guide/15-pairing-evidence.md)
- [Gold fields from the reference SQL](docs/guide/16-gold-fields.md)
- [Fused value grounding: feed both value arms to one prompt seam](docs/guide/17-fused-value-grounding.md)
- [Paired value-grounding pricing: McNemar on the question, not the field](docs/guide/18-value-pricing.md)
- [Partial-coverage pricing: when a p-value of 1 means the ruler is broken](docs/guide/19-partial-coverage-pricing.md)
- [Zero-LLM column and value recall: provider-agnostic, no accuracy claim](docs/guide/20-zero-llm-column-recall.md)
- [The recall-to-prompt seam: inject recall into Likely columns, opt-in and byte-safe](docs/guide/21-recall-prompt-seam.md)
- [Measuring the seam before you pay: zero-LLM hint coverage and the prototype-key bug](docs/guide/22-recall-seam-ceiling.md)
- [Wiring zero-LLM recall into the product ask: the experiment/product seam](docs/guide/23-product-recall-seam.md)
- [Pricing the recall seam in execution: the one-lever recall arm](docs/guide/24-recall-execution-arm.md)
- [Pricing OpenSearch-SQL's alignment half without a dispatch: post-hoc replay](docs/guide/25-posthoc-alignment-replay.md)
- [Gating the condition audit, why the 4.90pp gap is already priced, and an honest worst-db report](docs/guide/26-condition-audit-gate.md)
- [Reading OpenSearch-SQL at the source — why it changes no number](docs/guide/27-opensearch-source-audit.md)
- [An honest percentage for an empty render, and a claim checked against the real corpus](docs/guide/28-honest-empty-render-report.md)
- [Reading LIDA at the source — a training-free Text2Viz peer, checked mechanism by mechanism](docs/guide/29-lida-source-audit.md)
- [Two training-free leaders run on our runner under our model, and what the generation-side gap really supports](docs/guide/30-same-model-competitor-run.md)
- [Making a same-model run affordable — small-database subsets and a scorer input that lands](docs/guide/31-dispatchable-small-db-subset.md)
- [The optional chart advisor](docs/guide/32-optional-chart-advisor.md) — the best measured mark, available in the product and off by default: what it costs per refused row and why the default path is deliberately free
- [The pre-dispatch alignment guard and the opt-in judge](docs/guide/33-alignment-guard-and-advisor-judge.md) — two instruments that spend no model call: one refuses a dispatch whose prompt does not carry what it claims, the other prices an advisor's answer after the fact
- [The closed-lever registry](docs/guide/34-closed-lever-registry.md) — why a paid experiment can be refused before it is bought, and why an unregistered lever is allowed through rather than blocked
- [When a guard misses the lever it was built to stop](docs/guide/35-when-a-guard-misses-the-lever.md) — a correction: the registry that closed seven levers let the eighth through under a spelling it had not foreseen
- [A closed lever must stay closed under respelling](docs/guide/36-normalizing-closed-lever-names.md) — case, padding and separators fold to one name, so `Cross-Vendor` cannot reopen `cross_vendor`
- [A same-model gap is only as fair as the weaker arm](docs/guide/37-arm-parity-not-mechanism-exhaustion.md) — why comparing a prompt to a competitor means holding the model fixed and checking the weaker arm is not the one being improved
- [When a stronger aggregator loses](docs/guide/38-when-a-stronger-aggregator-loses.md) — pool width and conversion are a product: five votes over a weaker pool can beat three over a stronger one
- [The generation arm](docs/guide/39-generation-arm.md) — a model writes the chart program: the second Text2Viz arm, its allowlist, and what it is allowed to import
- [Reading the generation arm](docs/guide/40-generation-readout.md) — two denominators and one pre-registered verdict, so a rate cannot be quoted over the row set that flatters it
- [Reverse-ablation pricing](docs/guide/41-generation-ablation.md) — what the committed answers already contain, priced without a dispatch
- [Dispatching a reverse-ablation variant](docs/guide/42-ablation-dispatch.md) — the arm that removes one mechanism at a time and the pre-registration that fixes the verdict before the run
- [Execution-feedback self-repair](docs/guide/43-generation-repair.md) — the next training-free lever, priced before it is bought: which failures a second turn can fix and which ones it cannot
- [The generation guard](docs/guide/44-generation-guard.md) — a real file-IO bypass, found and closed, and the test that would have caught it
- [Why the render worker has a second isolation layer](docs/guide/45-worker-sandbox.md) — what stops a generated program from reaching the machine, beyond the first layer
- [An allowlisted module is not a filesystem capability grant](docs/guide/46-file-capability-boundary.md) — the difference between importing `os.path` and holding the capability to read a file
- [A renamed capability is still a capability](docs/guide/47-alias-capability.md) — a live file-read escape that survived a name-based check
- [The reference is the boundary](docs/guide/48-reference-site-boundary.md) — why call-site alias tracking is not enough, and what to track instead
- [The boundary is only as complete as its member list](docs/guide/49-member-list-completeness.md) — an inventory of what a sandbox must enumerate, and the member it had missed
- [Auditing file-facing members by signature, not by name](docs/guide/50-signature-surface-audit.md) — the members whose *signature* reaches the filesystem whatever they are called
- [Why `io`, `StringIO` and `BytesIO` are reserved names](docs/guide/51-reserved-memory-names.md) — the in-memory file objects that are a file capability with a different noun
- [Why the sandbox allowlists import paths, not just root modules](docs/guide/52-import-path-boundary.md) — `import a.b.c` reaches a module the root allowlist never saw
- [Why the sandbox refuses `from X import *`](docs/guide/53-star-import-boundary.md) — the one import form whose members cannot be checked before they are bound
- [What has to be true before these packages can be published](docs/guide/54-npm-publication-readiness.md) — the readiness gate: entry points, types, licences and the dry-run that does not spend a token
- [Why the sandbox audits attributes of an imported root](docs/guide/55-attribute-reachable-children.md) — a reachable child is a capability even when the root is allowlisted
- [Why the sandbox gates names brought in by `from … import …`](docs/guide/56-from-import-name-boundary.md) — the names an import binds, which is a different set from the module it binds them from
- [Why the sandbox guards what a module attribute resolves to](docs/guide/57-reexport-module-guard.md) — a re-export is a second name for the same capability
- [Runbooks: six failures and their drills](docs/runbooks/README.md)
- [Changelog](CHANGELOG.md)
- [Production checklist](docs/guide/07-production.md)
- [Architecture](docs/architecture.md)
- [Design contracts and extension boundaries](docs/design-contracts.md) — the evidence tiers, the shipped layering, and the graph-query / presentation-adapter contracts; what is measured here versus blueprint (recorded) from an external POC
- [Decisions](docs/adr/0002-priced-promotion.md) — why a promoted prompt is a priced decision, and what the tariff replaced
- [Glossary](docs/glossary.md)
- [Benchmarks and ablations](docs/benchmarks.md)
- [What a reading costs](docs/cost.md) — the ledger, the store that makes a second reading nearly free, and the rules that keep a bill from arriving as a surprise
- [Publishing the packages with OIDC](docs/guide/58-oidc-release.md) — the eleven packages, the one-time npmjs.com trusted-publisher setup, and the tag/manual-dry-run release path
- [DPC candidate selection](docs/guide/59-dpc-dual-paradigm.md) — normalize, align rows by optimal matching, and rank SQL candidates by bipartite-set F1 against an independent reference
- [APEX agentic exploration](docs/guide/60-apex-exploration.md) — the provider-agnostic EXPLORE/REFINE/SQL/CONFIRM Hypothesis-Verification loop and its paired readout
- [Producing credentialed DPC/APEX artifacts](docs/guide/61-dpc-apex-producer.md) — the dispatched producer that executes real candidates and gold rows, prices the run, and feeds the paired readouts
- [The independent reference source in DPC](docs/guide/62-independent-reference-source.md) — the `gold` calibration mode versus the `derived`, product-reachable reference; how the artifact names its source, how to reproduce the readout in a product, and why `derived` stays opt-in after a net-0 paired result
- [The opt-in APEX budget hint](docs/guide/63-apex-budget-hint.md) — why a weak model never converges without a visible step budget, and the evidence-gated A/B that decides whether the hint becomes the default
- [The word a column adds to a name](docs/guide/64-column-convention-fit.md) — the third value rewrite: a literal the store holds nowhere, fitted to the only value its column holds one content word away, with the two statement shapes where a miss stops meaning "no rows"
- [The word index for the fit](docs/guide/65-word-index-for-the-fit.md) — the question the fit asks four hundred times, and the index that answers it without a scan
- [Shipping the combination the benchmark measured](docs/guide/66-shipping-the-measured-combination.md) — `GRAPH_RECIPE` as the arm in data, the parity test that makes a promotion one edit, the standard-error rule that stopped a gate refusing noise, and the eight-token probe that asks the endpoint before a graph is loaded
- [What a refused statement taught](docs/guide/67-what-a-refused-statement-taught.md) — eight of eighteen "unexecutable" statements were SQL quoting in a Cypher dialect; the scanner that reads a doubled quote, the repair that respells it, and the two spellings it deliberately refuses to guess at
- [What each mechanism is worth](docs/guide/68-what-each-mechanism-is-worth.md) — `bench:graph:ladder`: the pool readings as a ladder of code states, the step computed from the switch table rather than from the arm's name, and why an unpaired bound sits beside a paired exact test
- [Reading a board you did not write](docs/guide/69-reading-a-board-you-did-not-write.md) — the Text2Sparql board over the published corpus: coverage, a gold replay that fails loudly when the harness is wrong, and a published system re-scored as the calibration — plus the two silent traps, a backslash that is `PN_LOCAL_ESC` rather than damage, and a graph the archive names differently from the corpus
- [The second reading of an answer](docs/guide/71-the-second-reading-of-an-answer.md) — `compareIgnoringAuxiliary` in the kit beside `sameResult`: the two conditions that let a column be left out, the equal-width guard that makes `lost` structurally zero, the equality you pass in so `strict` is the number you publish, and why 624 and 639 are one file read twice rather than a score and its replacement
- [The card under a token budget](docs/guide/72-the-card-under-a-token-budget.md) — `tokenBudget` on `renderMacSqlCard`: the positional policy against the weighted one, why the output stays in card order while the selection does not, and the two numbers from BIRD Mini-Dev — 400 tokens keeps 58.8% of the columns the gold statement needs against 49.5%, plus the finding that a relevance-weighted order keeps *fewer* fields while keeping the right ones
- [The configuration a caller can see](docs/guide/73-the-configuration-a-caller-can-see.md) — seventeen levers in five groups, the trace that says why each value is what it is, the rejections that name the typo, and the three things this deliberately does not let you configure
- [What a failure means](docs/guide/74-what-a-failure-means.md) — the diagnostic that carries its repair, the codes and whether a retry can help, and why the three closed sets are generated rather than written
- [Running it: the server this repository now has](docs/guide/75-running-the-server.md) — one subcommand over stdio, the four engines and their read-only rule, the six tools every deployment can answer and the seventh that needs `--llm`, and the catalog read that makes the seventh possible
- [The knowledge layer](docs/knowledge/README.md) — one page per closed set: what each of the 22 series types is for, what each of the 15 lint rules catches, and what each of the 15 error codes means
- [Bringing your own backend, and your own host](docs/guide/70-bring-your-own-backend.md) — the three seams (engine, driver, port) with their optional-dependency manifest, LadybugDB as the embedded Cypher engine after Kùzu was archived, the two HTTP graph ports that need no driver, and why the injection path is `./host` while `./react` stays as a deprecated alias of the same function
- [The host integration contract](docs/guide/76-host-integration-contract.md) — the surface a foreign repository pins: entry points and exports, `CompiledChart`, the five component signatures, the 18-entry error map, the four contract digests (`hostContractDigest()` covering marks, signatures and codes), registry lifetime with `createHostDataRegistry()`, `queryRef` order semantics, guard/spec synchronisation, and the embed-from-source recipe
- [Observability: stage callbacks, failure callbacks and metrics](docs/guide/77-observability-metrics-and-callbacks.md) — `ObservabilityOptions` on the runner, pipeline, graph asker/generator, HTTP provider and MCP forwarders; the `StageEvent`/`LlmCallEvent`/`TransportEvent` union, the 15-stage vocabulary, terminal vs repaired failures, and `createMetricsCollector()` for immutable per-host snapshots
- [The host-side memory connector fixture](docs/guide/78-microglia-connector.md) — `test/fixtures/microglia/bridge.ts`, a host-side fixture (not shipped) over the generic `observability`, `onTraceStart`, `recallOnFailure`, `PromptOptions.knowledge` and `AskResult.traceId` hooks: one task per trace and one run per attempt, recall keyed by failure class only after a failed answer, feedback forwarded to the accepted run, scope supplied by the host, structural pre-release linking with zero microglia imports, byte-identical prompts when no pack exists, and the pre-registered live-pairing targets and costs
- [Sessions over MCP and the CLI, and optional host memory](docs/guide/79-sessions-and-host-memory.md) — `sessionId` on `ask_question`, `ask_sparql`, `ask_cypher` and `query_metric`; `nl2charts ask --session` over the JSONL journal; the `DialogueContextPort` seam; and the host-side `RecallSource` seams with their zero-call ceilings
- [One model, three targets: SQL, SPARQL and Cypher](docs/guide/80-one-model-three-targets.md) — `compileQuery(..., { target })` on one semantic model, the capability profile and named refusals, `rowsToTriples`/`rowsToNodesEdges`, the MCP `target`/`backend` arguments and `describe_model` capability output, and the 27/27 + 9/9 equivalence run
- [Observability with OpenTelemetry](docs/guide/81-observability-otel-and-dimensions.md) — the `@agentix-e/nl2charts-otel` adapter, root/stage/LLM/transport spans, 16 metric instruments, structured logs, host dimensions and the trace-id identity rule
- [Pipeline node callbacks](docs/guide/82-pipeline-node-callbacks.md) — `PipelineCallbacks`, the 24-node vocabulary, observe versus intervention planes, bounded payloads, timeouts and byte-identical prompts
- [nvAgent's validator read at the source and priced at zero calls](docs/guide/83-nvagent-validator-audit.md) — the Processor/Composer/Validator loop at commit a37209e6, why VisEval and nvBench 2.0 are not one board, and the zero-call `feedback-probe` readings of the `anyHard`/`allHard`/`anyCode`/`allCode` triggers on the frozen chat-dev and reasoner-dev arms
- [The validator-feedback repair arm on nvBench 2.0](docs/guide/84-validator-feedback-repair.md) — the `anyHard` trigger over the top-3 frozen predictions, one repair call carrying the rejected chart and its verifier codes, the registered +2.0pp gate, and the CNY 1.21 chat-first ceiling
- [The in-context pool selector on nvBench 2.0](docs/guide/85-llm-pool-selector.md) — the `llm-select` arm over the frozen chat-dev artifact, why every fitted selector closed, what one selector call reads and how its reply becomes the top-3
- [The wide candidate pool on nvBench 2.0](docs/guide/86-wide-candidate-pool.md) — the seven edit families of `pool-wide.ts` (heat-map colour count, cue-free aggregates, `y` bin, `timeUnit: year`, `sort`, `oneOf`, fieldless/axis combinations), the `verifyChart` heat-map colour-count fix, the `--pool wide` flag on `replay-gvs`/`fit-gvs`, the zero-call dev readings (67.47 -> 73.73% / 69.60 -> 73.47% oracle hit rate) and the pre-registered `wide-pool-refit`
- [Embedding traffic control and rate-limit backoff](docs/guide/87-embedding-traffic-control.md) — what the http embedding provider does with a 429 (pacing, `Retry-After` in both wire forms, shared cooldown, adaptive widening), the hosted profile's traffic settings and the round-520 dispatch that used them
- [Channel-level selection policy on nvBench 2.0](docs/guide/88-channel-selection-policy.md) — the 27 pure channel features, the 28-weight logistic policy, the `modelOrder: score` reply rerank, the four rosters and the gate-aware roster choice, `--selector channel` and `--channel-policy`
- [Channel interaction basis on nvBench 2.0](docs/guide/89-channel-interaction-basis.md) — the 52-feature basis (27 channel features + `modelAuthored` + 24 frozen quadratic interactions), the round-522 error decomposition, backward-compatible policy weights and the design-time lexical numbers
- [Expanded channel basis and composed candidate pool on nvBench 2.0](docs/guide/90-expanded-channel-basis.md) — the 166-feature basis (27 channel features + `modelAuthored` + 10 source indicators + 128 fixed quadratic interactions), the chart template grammar, the 120-candidate composed pool, backward-compatible policy weights, and the round-523/524 registered readings
- [Three parallel ranking arms on nvBench 2.0](docs/guide/92-three-parallel-arms.md) — the round-526 parallel arms (per-template calibration, fitted overlap exponent, reply-position feature), per-arm embedding backoff and pacing, and the registered reading (champion chat-dev 42.05% / chat-test 39.87% / reasoner-dev 45.61% F1@3)
- [Three ranking arms on the exponent-0 champion base](docs/guide/93-zero-base-arms.md) — the round-527 parallel arms (per-template calibration, per-source calibration, verifier-warning indicators) on the champion base `overlapExponent: 0`, with the same gates, per-arm backoff and cost ceiling; registered reading champion chat-dev 42.07% / chat-test 40.09% / reasoner-dev 46.38% F1@3 via per-source calibration (floor 0.02)
- [Three per-source arms on nvBench 2.0](docs/guide/94-per-source-arms.md) — the round-528 parallel arms on the per-source champion base (joint source-by-template calibration, per-source Platt/isotonic choice, verifier-warning by model interactions), with the same gates, per-arm backoff and cost ceiling; registered reading champion chat-dev 42.34% / chat-test 40.61% / reasoner-dev 46.71% F1@3 via per-source Platt/isotonic choice (floor 0.02)
- [Three calibration-to-selection arms on nvBench 2.0](docs/guide/95-calibration-to-selection.md) — the round-529 parallel arms on the per-source champion base (beta calibration in the per-source choice, hierarchical shrinkage of per-source Platt maps, top-N rank-band calibration), the calibration-for-ranking literature scan behind them, and the same gates, per-arm backoff and cost ceiling — the registered readings: `veto-ensemble-aware-zero` clears the 46.90% bar at 46.91% reasoner-dev / 42.47% chat-dev / 40.56% chat test and becomes the champion; `veto-graded-zero` (45.32% / 41.83% / 39.32%) and `veto-ensemble-margin-zero` (46.66% / 42.28% / 40.72%, highest chat test read) close (closed levers 50, text2viz 25/50); registered reading champion chat-dev 42.48% / chat-test 40.49% / reasoner-dev 46.80% F1@3 via beta calibration (floor 0.02)
- [Expected-F1 cutoff, calibrated ensemble and warning veto on nvBench 2.0](docs/guide/96-decision-rule-and-ensemble.md) — the round-530 parallel arms on the beta champion base (per-question expected-F1 truncation replacing the fixed floor grid, per-source hedged ensemble of OOF-tied calibrators, selection-time veto of `W_AGG_UNGROUNDED`), the decision-rule literature scan behind them, and the same gates, per-arm backoff and cost ceiling — the registered readings: `veto-ensemble-aware-zero` clears the 46.90% bar at 46.91% reasoner-dev / 42.47% chat-dev / 40.56% chat test and becomes the champion; `veto-graded-zero` (45.32% / 41.83% / 39.32%) and `veto-ensemble-margin-zero` (46.66% / 42.28% / 40.72%, highest chat test read) close (closed levers 50, text2viz 25/50); registered reading champion chat-dev 42.67% / chat-test 40.54% / reasoner-dev 46.90% F1@3 via the `W_AGG_UNGROUNDED` selection veto (floor 0.02)
- [Veto scope, hedged veto-ensemble and veto-aware calibration on nvBench 2.0](docs/guide/97-veto-scope-and-conditional-calibration.md) — the round-531 parallel arms on the veto champion base (all-code ungrounded veto, deduplicated veto-plus-ensemble calibration, calibrators fitted on rows surviving the veto gate), the selective-risk and calibration-selection literature scan behind them, and the registered readings: all three miss the 46.90% promotion bar (`veto-ensemble-zero` 46.86%, chat test 40.56%; `veto-aware-calibration-zero` 46.80%, chat test 40.59%; `veto-all-ungrounded-zero` 42.55%, 33 duplicates), so the champion `veto-agg-ungrounded-zero` stays at chat-dev 42.67% / chat-test 40.54% / reasoner-dev 46.90%
- [Graded veto, veto-ensemble-aware calibration and a fitted ensemble margin on nvBench 2.0](docs/guide/98-graded-veto-and-fitted-ensemble-margin.md) — the round-532 parallel arms on the veto champion base (`veto-graded-zero` with 0.5 factors on `W_UNGROUNDED` and `W_FILTER_UNGROUNDED` behind the hard aggregate gate, `veto-ensemble-aware-zero` composing the two round-531 near-misses, `veto-ensemble-margin-zero` pricing the hedge width on the pre-registered grid by out-of-fold log-loss), the weighted-calibration and margin-aware literature scan behind them, and the same gates, per-arm backoff and cost ceiling — the registered readings: `veto-ensemble-aware-zero` clears the 46.90% bar at 46.91% reasoner-dev / 42.47% chat-dev / 40.56% chat test and becomes the champion; `veto-graded-zero` (45.32% / 41.83% / 39.32%) and `veto-ensemble-margin-zero` (46.66% / 42.28% / 40.72%, highest chat test read) close (closed levers 50, text2viz 25/50)
- [The completed candidate pool and the fourth filter wave on nvBench 2.0](docs/guide/99-completed-candidate-pool-and-filter-wave.md) — the round-533 pool-surface arms on the round-532 champion base (`veto-ensemble-aware-zero` on pool `complete` and pool `complete-filter`): the zero-call atom-diff diagnosis of the 133/130 composed-pool misses, colour-any and size-any third wave (cap 200), filter-synthesis fourth wave (cap 260), literature scan (CACC interface tax, PoolDPP/DSR, VegaChat), gates raised 0.50pp out of the noise band and the cost ceiling — pre-registered; both arms closed (champion unchanged at 42.47% / 40.56% / 46.91%, oracle rose to 86.13% / 82.83% / 85.60% without converting into top-3 selection)
- [Variant-aware selection floor on nvBench 2.0](docs/guide/91-variant-aware-selection.md) — why the round-504 F1 stopping threshold discounts near-variant golds, the optional `probabilityFloor` on `selectPolicy` and `ChannelPolicy`, the pre-registered floor grid fitted out-of-fold on chat-dev, and the registered round-525 reading (chat-dev 40.24% / chat-test 38.58% / reasoner-dev 43.98% F1@3)
- [Support and query-relative feature blocks on nvBench 2.0](docs/guide/100-support-and-query-relative-features.md) — the round-534 zero-call ranking arm on the round-533 `complete-filter` pool: 21 support features (aggregate states, per-channel mention, filter literal support, mark phrase, covered mass, unused strongest mention) and 48 query-relative features (verified-cohort standardization), the 242-column basis, backward-compatible policy weights, local composed-pool screening (25.78 → 39.99 F1@3) and the two pre-registered arms (`support-basis-zero`, `query-basis-zero`) — the registered readings: `support-basis-zero` 43.44% / 47.25% / 42.09% (7 duplicates) and `query-basis-zero` 44.12% / 47.81% / 43.09% (11 duplicates) both clear the F1 gates but close on the <= 3 duplicate-field test gate (champion unchanged 42.47% / 40.56% / 46.91%, closed levers 54, text2viz 29/54)
- [Valid fallback and verified rescue on nvBench 2.0](docs/guide/101-valid-fallback-and-verified-rescue.md) — the round-535 selection-path repair on the round-534 `query-basis-zero` base: why `duplicateGvs <= selection.fallback` on every arm (`verifyChart` rejects repeated fields with `E_DUPLICATE_FIELD` so only the fallback slice can leak them), the optional `dedupeFallback` flag that filters duplicate-field charts out of the fallback slice (monotone non-decreasing in per-question F1@3) and the optional `rescueVerified` flag that reruns the exact F1-gain rule over verified candidates when a `probabilityFloor` abstains, the literature scan (DCCD, validation-as-gate, verify-and-backtrack, calibrated abstention, TrajSelector) and the two pre-registered arms (`query-basis-dedup`, `query-basis-rescue`) — both arms read green on the Runner (`query-basis-dedup` 44.10% / 47.71% / 43.12% and `query-basis-rescue` 44.26% / 47.74% / 43.07% chat-dev / reasoner-dev / chat test, 0 duplicates each; `query-basis-rescue` becomes the new champion, `query-basis-dedup` passes every gate and is second by reasoner-dev)
- [Pairwise and hybrid weight objectives on nvBench 2.0](docs/guide/102-weight-objective-pairwise-and-hybrid.md) — the round-536 weight-fit objective arm on the round-535 `query-basis-rescue` champion base: the RankNet pairwise logistic loss over within-question positive-negative pairs (`weightObjective: pairwise`, deterministic cap 128 pairs per question), the hybrid BCE + RankNet objective (`weightObjective: hybrid`, pointwise rows anchor the absolute scale while pairs sharpen within-question order), the literature scan (BandRank arXiv:2612.36574, reranking scaling laws, LTR loss survey), backward-compatible policy weights, and the two pre-registered arms (`query-basis-pairwise`, `query-basis-hybrid`)

## License

Apache-2.0.
