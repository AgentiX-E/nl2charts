# Semantic layer targets: one model, one plan, three query languages

Round 455. The semantic layer compiles a `MetricQuery` against a `SemanticModel` to SQL
(`compileQuery` → `Plan` → `Optimize` → `Lower` → `Render`). The graph stack is a separate path:
`ask_sparql` and `ask_cypher` hand a schema (`OntologySchema` or `GraphSchema`) and a question to
a model or a rule table and return a statement string. There is no metric model on the graph
path, so "total revenue by region" cannot be asked of a graph store except by asking a model to
write the whole SPARQL or Cypher query — with the predicates, the fan-out hazard and the grain
decided by the model every time.

This document designs the semantic layer as a **language-neutral compiler**: the semantic model
and the relational plan stay what they are; rendering becomes one of three targets (`sql`,
`sparql`, `cypher`); what a target cannot express is refused by name.

## 1. Why the plan IR is already the neutral layer

`PlanNode` (`packages/core/src/semantic/plan.ts`) is relational and dialect-free: `read`,
`aggregate`, `join` (left/inner), `compute`, `window`, `setOp`, `project`, `filter` (post-aggregate),
`sort`, `limit`. The SQL renderer is the only place that knows SQL. The v4 notes already say the
stage pipeline is data so that a new metric kind is a pipeline rather than a branch — the same
argument extends to the output language: a new target is a renderer, not a new planner.

So the change is an output stage:

```
MetricQuery ──Plan──▶ PlanNode ──Optimize──▶ PlanNode' ──Lower──▶ ? ──Render──▶ statement
                                                              │
                                          SQL:      CTE list (SqlPlan) ─▶ renderSqlPlan
                                          SPARQL:   pattern tree      ─▶ renderSparqlPlan
                                          Cypher:   clause list       ─▶ renderCypherPlan
```

SQL keeps its lowerer and renderer unchanged, so every byte-identical assertion the repository
already makes stays true.

## 2. Contract

```ts
// packages/core/src/semantic/targets/types.ts, exported from @agentix-e/nl2charts-core/semantic
export type QueryTarget = 'sql' | 'sparql' | 'cypher';

export interface TargetCapabilities {
  readonly target: QueryTarget;
  readonly metricKinds: readonly MetricKind[];      // kinds the target can lower
  readonly joins: { readonly inner: boolean; readonly left: boolean; readonly semi: boolean };
  readonly filteredAggregate: boolean;              // aggregate FILTER (WHERE ...)
  readonly having: boolean;
  readonly timeGrains: readonly TimeGrain[];
  readonly setOps: readonly SetOpKind[];
  readonly window: boolean;                         // cumulative / offset / rank / time_shift
  readonly aggregatePredicates: boolean;            // correlated aggregate predicate (SQL only)
  readonly expressions: boolean;                    // expression metrics (date_diff)
}

export function targetCapabilities(target: QueryTarget): TargetCapabilities;

export interface CompileOptions {
  readonly optimize?: boolean;
  readonly target?: QueryTarget;      // default 'sql'
  readonly mapping?: GraphMapping;    // required for sparql/cypher; derived if omitted
  readonly iriBase?: string;          // shorthand when mapping is omitted
}
```

`CompiledQuery` becomes:

```ts
export interface CompiledQuery {
  readonly target: QueryTarget;
  readonly statement: string;         // canonical output for any target
  readonly columns: readonly string[];
  readonly plan: Plan;
  readonly optimizedPlan: PlanNode;
  readonly sqlPlan?: SqlPlan;         // SQL only
  readonly sql?: string;              // SQL only; kept so every existing caller and snapshot compiles unchanged
  readonly mapping?: GraphMapping;    // graph targets only: the names the statement was rendered with
}
```

`compileQuery(query, model)` with no `target` behaves exactly as today (`sql`, `statement === sql`).

**Implementation state (round 463).** The capability profiles, `assertTargetSupports`,
`TableDef.key`, `deriveGraphMapping` and the `CompiledQuery` shape landed in round 458; round 460
added the SPARQL renderer and round 462 the Cypher one. `compileQuery(query, model, {target})`
builds and optimises one plan and renders it through `renderSparqlPlan` or `renderCypherPlan`;
the result is `{target, statement, columns, plan, optimizedPlan, mapping}`, with the mapping
derived from `iriBase` (default `DEFAULT_IRI_BASE`) when omitted. SQL output is byte-identical and
`compileQuery(query, model)` still returns the same SQL string. No target refuses with
`TARGET_NOT_IMPLEMENTED` any more: an in-profile query is lowered deterministically to a
statement and an out-of-profile one is refused by name before planning. The profile gained
`aggregatePredicates`: a correlated aggregate predicate refuses on both graph targets with
`TARGET_UNSUPPORTED_FEATURE`/`aggregatePredicate`, a `median` aggregate refuses with
`medianAggregate`, and a semi-additive metric refuses as `window` on any target without window
functions. The Cypher engine is LadybugDB (`lbug` 0.14.3) through `createCypherEngine`; a
`CypherDriver` is injectable, so `kuzu` remains a drop-in. One engine defect was measured on
the way and is worked around in `packages/node/src/graph-engines.ts`: `lbug` 0.14.3 encodes an
integral `number` parameter into a `DOUBLE` column as an `INT64` bit pattern (20.0 reads back
as 1e-322), so `canBulkLoad` falls back to the literal `CREATE` path when a `DOUBLE` column
holds an integral value; a regression test asserts `[20, 10.5, 5]` round-trips.

Round 463 wired those targets through the MCP surface (§8): `query_metric` and `explain_metric`
take `target` and `query_metric` takes `backend`; graph targets compile through the same plan IR
and execute through an injected `GraphDbPort`/`OntologyDbPort`; `describe_model` reports
`targets: {sql, sparql, cypher}` with `available`, `missingKeys` and an optional `refusal`; guide
80 shows the same model compiled to the three languages and names the refusal codes.

Before the plan is built, `assertTargetSupports(model, query, target)` checks the query against
the target's capability profile and throws `NL2C_E_NOT_SUPPORTED` with a detail code:

| Detail code | Meaning |
| --- | --- |
| `TARGET_UNSUPPORTED_METRIC` | the query selects a metric kind the target cannot lower |
| `TARGET_UNSUPPORTED_FEATURE` | a feature (window, set operation, filtered aggregate, grain, expression) is outside the profile |
| `TARGET_UNSUPPORTED_JOIN` | a join shape the target cannot express |
| `MISSING_GRAPH_KEY` | a graph target needs a table key and neither `TableDef.key` nor a relationship supplies one |
| `TARGET_UNSUPPORTED_TYPE` | a column type has no mapping in the target |

Checking before planning matters: a renderer that throws half-way through leaves a plan that looks
valid; a refusal before the plan says the truth in one place.

## 3. The mapping: tables to a graph

A semantic model is written over tables, columns and foreign-key relationships. A graph store
holds nodes/triples and edges. The mapping is a deterministic function of the model plus an IRI
base, overridable per piece:

```ts
export interface GraphMapping {
  readonly iriBase: string;
  readonly keys: Readonly<Record<string, readonly string[]>>;       // table -> key columns
  readonly classOf?: Readonly<Record<string, string>>;              // table -> class/label
  readonly propertyOf?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly relationshipOf?: Readonly<Record<string, string>>;       // relationship id -> RDF property / edge type
}

export function deriveGraphMapping(model: SemanticModel, options: { iriBase: string }): GraphMapping;
```

Default naming (all escaped; no singularisation heuristic — a heuristic that turns `status` into
`statu` is a language bug in the schema):

| Model element | RDF (SPARQL) | Property graph (Cypher) |
| --- | --- | --- |
| table `orders` | class `{base}orders` | label `:orders` |
| row, key `(id)` | `{base}orders/id/{escaped-id}` | node `(:orders {id: ...})` |
| column `amount` | property `{base}orders#amount` | node property `amount` |
| relationship `customers` from `orders.customer_id` to `customers.id` | object property `{base}rel/orders_customers_customer_id_id` | edge type `ORDERS_CUSTOMERS` with direction `(:orders)-[:ORDERS_CUSTOMERS]->(:customers)` |
| literal types | `number`→`xsd:decimal`, `string`→`xsd:string`, `date`→`xsd:date`, `boolean`→`xsd:boolean` | native types |

`TableDef.key` is an optional new field (`readonly key?: readonly string[]`). When absent, the key
is derived from relationships: for a `many_to_one` relation, the `to` columns are a key of the `to`
table. When neither is present, a graph target refuses with `MISSING_GRAPH_KEY` rather than
inventing an identity (entries are compared by key in Cypher's `=` and by IRI in SPARQL; an
identity chosen by guess is a silent wrong join).

## 4. Capability profiles (v1)

The profile is data and is asserted in one module. The table below is the target state; the
implementing round confirms each cell against the two real engines the repository already ships —
`createSparqlEngine` and the `kuzu` Cypher driver in `node` — and any cell whose semantics cannot
be made equal to SQL moves to "refused". A refusal is always preferred to an approximation: a
`SUM(IF(..., 0))` that counts nulls differently from `SUM(x) FILTER (WHERE ...)` is a wrong
number, not a portability win.

| Feature | SQL | SPARQL 1.1 | Cypher (openCypher subset) |
| --- | --- | --- | --- |
| `simple`, `ratio`, `derived`, `share` | yes | yes | yes |
| `conversion` (aggregate over predicates) | yes | yes | yes |
| `expression` (`date_diff` metric) | yes | no (no date arithmetic in core SPARQL 1.1) | no (engine-specific) |
| `cumulative`, `offset`, `rank`, `time_shift` (window) | yes | no (no window functions) | no (no window functions) |
| filtered aggregate (`FILTER (WHERE ...)`) | yes | no (no FILTER over an aggregate in SPARQL 1.1) | no (`sum(CASE ...)` differs on nulls) |
| inner join | yes | yes (shared variable / BGP) | yes (`MATCH`) |
| left join | yes | yes (`OPTIONAL`) | yes (`OPTIONAL MATCH`) |
| semi-join (`EXISTS` filter) | yes | yes (`FILTER EXISTS`) | yes (`EXISTS { ... }`, engine-checked) |
| `having` | yes | yes (subquery + `FILTER`) | yes (`WITH ... WHERE`) |
| `orderBy` / `limit` | yes | yes | yes |
| `union` (distinct) | yes | yes | yes |
| `union all` | yes | yes (multiset `UNION`) | yes |
| `intersect` / `except` | yes | no | no |
| time grains | day/week/month/quarter/year | year, month, day (built with `YEAR()/MONTH()/DAY()` and typed literals) | engine function table; per-grain flag |
| `count_distinct` | yes | yes | yes |
| correlated aggregate predicate | yes | no (`aggregatePredicate`) | no (`aggregatePredicate`) |
| `median` aggregate | yes | no (`medianAggregate`) | no (`medianAggregate`) |
| semi-additive metric | yes | no (needs `window`) | no (needs `window`) |

Consequences that are named, not hidden:

- A query whose metric is `offset` or `rank` compiled to SPARQL refuses with
  `TARGET_UNSUPPORTED_METRIC`; it does not degrade to a plain aggregate.
- A query with `metricFilters` refuses with `TARGET_UNSUPPORTED_FEATURE` on both graph targets.
- A `union` of two plans is renderable; `intersect`/`except` refuse with
  `TARGET_UNSUPPORTED_FEATURE`.

## 5. Rendering rules

### 5.1 SPARQL

- Projection: `SELECT ?alias ... WHERE { ... } GROUP BY ... ORDER BY ... LIMIT n`.
- `read(table)` is the triple pattern for the row's class and keyed IRI:
  `?r a {base}orders ; {base}orders#id ?id .` with filters as `FILTER(?p = "value"^xsd:string)` or
  `VALUES ?p { ... }` for `in`.
- `join` pairs are equality on the mapped key expressions; an inner join adds the patterns to the
  same group; a left join wraps the optional side in `OPTIONAL { ... }`.
- `aggregate` renders `SUM(?x)`, `AVG(?x)`, `MIN`, `MAX`, `COUNT(DISTINCT ?x)`; the aggregate
  alias is bound in `SELECT`; `having` is rendered by wrapping the grouped pattern in a subquery
  and applying `FILTER(?alias > value)` outside it (SPARQL 1.1 has no `HAVING`).
- Ratio division renders `(?n / ?d)`; division by zero is a SPARQL type error, which leaves the
  variable unbound — the same value SQL's `nullif(..., 0)` produces in a projection.
- Literals are typed: numbers `"12.5"^^xsd:decimal`, dates `"2024-01-31"^^xsd:date`,
  booleans `true`/`false`.

### 5.2 Cypher

- `read` is `MATCH (r:\`label\`) WHERE ...` with one variable per row and one `AS` column per
  selected property; a correlated read (the right side of a join) is `MATCH` for an inner join
  and `OPTIONAL MATCH` for a left join, with the join key added as an equality predicate. A
  semi-join predicate is `EXISTS { MATCH (r)-[:\`TYPE\`]->(x) WHERE ... }` (the path may be
  several steps and reversed with `<-[:\`TYPE\`]-`).
- `aggregate` is `WITH <carry>, <group expressions> AS ..., <fn>(<col>) AS ...`; the group
  expression is the column or `(left(col, 7) + '-01')` / `(left(col, 4) + '-01-01')` for month
  and year grains (day is the column). A filtered aggregate is emulated with
  `count(CASE WHEN cond THEN 1 ELSE NULL END)` (count only; other fns are refused). `having`
  is a `WITH ... WHERE alias <> value` stage.
- `compute` passes the input variables through under their existing names and adds only the
  new expression alias; `WITH a AS b, expr` is rejected by lbug's binder when `b` is an
  aggregate-derived variable, while passing `a` unchanged is accepted. Division renders as
  `(CAST(l AS DOUBLE) / CAST(r AS DOUBLE))` (lbug returns null on zero). `project` renames
  through `WITH`.
- `window` (share) is `collect({c0: v, ...}) AS rows`, `sum(x) AS total`, `UNWIND rows AS r`
  then a second `WITH` projecting the share `CAST(...) / ...`.
- `sort`/`limit` lift to `WITH ... ORDER BY ... SKIP 0 LIMIT n`; `SKIP 0` is required because
  lbug rejects `WITH ... ORDER BY` without `SKIP` or `LIMIT`. The final `RETURN` projects
  `source AS \`column\`` and applies `ORDER BY` over the output alias with `ASC`/`DESC`, then
  `LIMIT n`.
- `UNION`/`UNION ALL` renders two complete `RETURN` blocks of equal width; it is allowed only
  at the top of the plan (a nested set operation refuses with `setOp`).
- Literals: strings `'...'` with `\'`/`\\`/newline/tab escaped, booleans `true`/`false`, dates
  `'YYYY-MM-DD'`; `!=` renders as `<>`, `IS NULL`/`IS NOT NULL` and `IN [...]` map directly.
  Unmapped columns refuse as `maskedColumn`, an unmapped relationship name as
  `UNKNOWN_RELATIONSHIP`, a bad `in` value as `BAD_PREDICATE`, a non-finite number or bad date
  as `BAD_LITERAL`.

### 5.3 Engine function table

Every construct whose syntax is not identical across engines (`date` extract/truncate, `EXISTS`
subquery form, numeric cast) is one entry in a small per-target function table. A capability flag
is derived from the table, so adding an engine is adding a table, not editing a renderer branch.

## 6. Cross-target equivalence proof (zero model calls)

The risk with three renderers is that they disagree silently. The test instrument is one dataset,
three materialisations, one result set:

```
fixture rows (DuckDB, existing eval/fixtures/semantic.sql)
   ├─ SQL     : createDuckDbEngine → compileQuery(target:'sql')    → rows
   ├─ SPARQL  : rowsToTriples(model, rows, mapping) → createSparqlEngine → compileQuery(target:'sparql') → rows
   └─ Cypher  : rowsToNodesEdges(model, rows, mapping) → lbug (createCypherEngine) → compileQuery(target:'cypher') → rows
```

`eval/semantic-targets.ts` (script `bench:semantic-targets`, zero LLM calls) and
`test/semantic-targets.test.ts`:

- `rowsToTriples` / `rowsToNodesEdges` are test-only helpers in `devkit` (the package that may be
  used only by tests). They are pure and deterministic.
- For every question in the existing semantic benchmark fixture **whose metric kind and features
  are inside the target's profile**, execute all three statements and compare canonical row sets:
  - numbers compare as decimals after a declared rounding (division results), strings exact, dates
    as ISO strings, null and unbound compare equal;
  - row order is ignored unless the query has an `orderBy`, in which case it is compared.
- For every question **outside** the profile, assert the detail code names the unsupported item —
  a refusal test for each cell marked "no" in §4.
- The report (`eval/out/semantic-targets.json`) counts: per target, compiled / refused-by-code /
  matched / mismatched; a single mismatch fails the gate.

The existing SQL snapshot tests stay untouched: `compileQuery(query, model)` still emits the same
bytes, and `compileQuery(query, model, { target: 'sql' })` must be byte-identical to it.

## 7. One model, one question, any engine (why this matters)

Because the LLM's job shrinks to producing a `MetricQuery` JSON (validated by `buildContext`), the
graph path inherits the SQL path's properties for free: no invented predicate, no fan-out
inflation (`grain first` is in the plan, not in the renderer), ambiguity refused with candidates,
and a deterministic statement that can be cached, diffed and audited. The published evidence that
ontological/query-layer grounding helps graph query accuracy (data.world's Text-to-SPARQL report
of 54.2% vs 16.7% for SQL on its benchmark, and 72.55% with an ontology-based query check)
motivates the direction, but those numbers are on a different protocol; they are cited as
orientation and are not comparable to our readings.

Optional later step: lift an existing graph schema into the same model, so a property graph or
ontology can be queried through the semantic layer without a relational schema:
`semanticModelFromGraphSchema(schema: GraphSchema | OntologySchema) → SemanticModel`, with each
label/class as a table and each property as a column. The lift is a data adapter, not a second
compiler; it is deferred until the three renderers are proven equivalent.

## 8. Surfaces

- Library: `compileQuery(query, model, { target })`, `targetCapabilities`, `deriveGraphMapping`,
  `assertTargetSupports`, `semanticModelDigest` (design in `semantic-conversation.md` §2.5).
- MCP (round 463): `query_metric` and `explain_metric` take optional `target` (`sql` default) and
  `query_metric` takes optional `backend`. A graph target compiles through the same plan IR and
  executes through a registered `GraphDbPort`/`OntologyDbPort`; `query_metric` returns
  `{target, language, statement, columns, rows, rowCount}`, `explain_metric` returns the
  optimized statement, `capabilities`, `columns`, `plan` and stages without executing, and a
  missing port, an ambiguous or unknown backend, or an out-of-profile query is refused with the
  declared detail code (`TARGET_UNSUPPORTED_*`, `MISSING_GRAPH_KEY`, or the backend-selection
  message). `describe_model` returns `targets: {sql, sparql, cypher}`, each with `available`,
  `missingKeys` and, when `deriveGraphMapping` refuses the model, `refusal: {code, message}`.
  Semantic turns on a graph target record `{language, statement}` in the session, and a model
  whose structural digest changes between turns is refused with `SESSION_SCOPE_CHANGED`. The
  `graph` tools (`ask_sparql`, `ask_cypher`) are unchanged — they remain the natural-language
  path; the semantic target is the metric path.
- Guide: guide 80 (`docs/guide/80-one-model-three-targets.md`) shows one model compiled to the
  three languages, the capability table, the refusal codes and the MCP surface.

## 9. Phasing

Rounds follow the unified schedule in `sota-roadmap.md` (round 456), which renumbered this table
from round 455's lane-local numbering; SPARQL runs in parallel with the conversation edit algebra.
The Cypher equivalence engine is `lbug` (LadybugDB, the maintained fork; Kùzu was archived in
October 2025), with `kuzu` still injectable as a `CypherDriver`; DuckDB, Oxigraph and lbug are all
already dependencies of `packages/node`.

| Round | Scope | Model calls | Cost | Gate |
| --- | --- | --- | --- | --- |
| 458 | capability profiles + `assertTargetSupports` + `TableDef.key` + `deriveGraphMapping` + `CompiledQuery` shape | 0 | ¥0 | SQL byte-identical; every capability cell has a refusal test; coverage ≥ 95% |
| 460 (done) | SPARQL lowerer + renderer; `rowsToTriples`; Oxigraph equivalence on the fixture | 0 | ¥0 | all in-profile questions matched; every out-of-profile question refused by name — 27/27 matched, 9/9 refused |
| 462 (done) | Cypher lowerer + renderer; `rowsToNodesEdges`; lbug equivalence (kuzu injectable) | 0 | ¥0 | same — 27/27 matched, 9/9 refused; lbug bulk DOUBLE fallback with regression test |
| 463 (done) | MCP `target`/`backend`, `describe_model` capability output, guide 80, eval ledger; `eval/semantic-targets.ts` committed | 0 | ¥0 | 31 MCP semantic-tool tests; `describe_model` targets profile per model; guide 80; `bench:semantic-targets` report 27/27 matched, 9/9 refused, zero mismatches |
| 466 (optional) | NL → `MetricQuery` arm on graph datasets (pre-registered) | per registration | ≤ ¥10 | ceiling first |

## 10. Rejected alternatives

- **SPARQL-to-SQL rewriting (OBDA style, e.g. Ontop).** That maps a virtual graph onto a
  relational source; here the store is the graph and the model is ours. Rendering directly is
  smaller, deterministic, and needs no rewrite engine.
- **A second semantic model for graphs.** Two models of one business fact drift; one model with a
  mapping is the point of a semantic layer (Apache Ossie's "define once").
- **Emulating windows with self-joins in SPARQL.** The semantics of `lag` over gaps (the v0.4
  offset limit is already documented) would differ from SQL; refusing is honest.
- **Letting the model write SPARQL/Cypher for the metric path.** That is the existing graph path;
  it has no grain guarantee and no fan-out guard. The semantic target exists to remove the model
  from that step.
- **Changing `CompiledQuery.sql` away.** Existing callers and snapshots depend on it; `sql` stays
  as the SQL target's `statement`.

## 11. Open questions

1. Does a graph target need an explicit `mapping` in the model (serialised with Ossie) rather than
   derived defaults? Deriving is zero-config; a model that needs a different IRI base passes one
   option. A persisted mapping can be added when a model is exported and reimported across
   systems.
2. Should `conversion` and `share` on SPARQL be lowered through subqueries (which would also make
   filtered aggregates expressible)? Yes in principle; the v1 profile refuses until the equivalence
   test proves the subquery form returns the same rows on Oxigraph.
3. Should the semantic target reuse the graph pipeline's `classifyEnvelope`/rendering for the
   answer card? It should, so a `query_metric` on a graph target answers in the same `GraphAnswer`
   shape as `ask_sparql`; the compiler returns the statement and the existing classifier renders it.
