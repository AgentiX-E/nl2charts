# One model, three targets: SQL, SPARQL and Cypher

A metric definition should not be rewritten for each store. `compileQuery` takes one
`MetricQuery` and one `SemanticModel` and compiles them to SQL, SPARQL or Cypher. The
target is a capability profile, not a second compiler: a feature the target cannot express
is refused by name before any statement is built, and the SQL target's output is
byte-identical to the output before graph targets existed.

## 1. The model and the query

```ts
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';

const model = {
  name: 'shop',
  tables: [{
    name: 'orders',
    key: ['order_id'],
    columns: [
      { name: 'order_id', type: 'number' },
      { name: 'region', type: 'string' },
      { name: 'amount', type: 'number' },
    ],
  }],
  relationships: [],
  dimensions: [{ name: 'region', table: 'orders', column: 'region', kind: 'categorical' }],
  metrics: [{
    name: 'orders',
    kind: 'simple',
    table: 'orders',
    aggregation: 'count',
    column: 'order_id',
    grain: ['order_id'],
    additivity: 'additive',
  }],
} as const;

const query = { metrics: ['orders'], dimensions: ['region'] };
```

The query is the same for every target:

```ts
compileQuery(query, model);                       // target defaults to 'sql'
compileQuery(query, model, { target: 'sparql' });
compileQuery(query, model, { target: 'cypher' });
```

## 2. One query, three statements

SQL (`target: 'sql'`), the default and the shape every existing snapshot records:

```sql
WITH
"n1" AS (SELECT "order_id", "region", "amount" FROM "orders"),
"n2" AS (SELECT "order_id" AS "order_id", "region" AS "region", count("order_id") AS "orders" FROM "n1" GROUP BY "order_id", "region"),
"n3" AS (SELECT "region" AS "region", sum("orders") AS "orders" FROM "n2" GROUP BY "region")
SELECT "region", "orders" FROM "n3"
```

SPARQL (`target: 'sparql'`):

```sparql
SELECT (?in2_region AS ?region) (SUM(?in2_orders) AS ?orders)
WHERE {
  {
    SELECT (?in2_in1_order_id AS ?in2_order_id) (?in2_in1_region AS ?in2_region) (COUNT(?in2_in1_order_id) AS ?in2_orders)
    WHERE {
      {
        SELECT ?in2_in1_order_id ?in2_in1_region ?in2_in1_amount
        WHERE {
          ?in2_in1_row a <https://nl2charts.dev/graph/orders> .
          OPTIONAL { ?in2_in1_row <https://nl2charts.dev/graph/orders#order_id> ?in2_in1_order_id }
          OPTIONAL { ?in2_in1_row <https://nl2charts.dev/graph/orders#region> ?in2_in1_region }
          OPTIONAL { ?in2_in1_row <https://nl2charts.dev/graph/orders#amount> ?in2_in1_amount }
        }
      }
    }
    GROUP BY ?in2_in1_order_id ?in2_in1_region
  }
}
GROUP BY ?in2_region
```

Cypher (`target: 'cypher'`):

```cypher
MATCH (r_in2_in1_n1:`orders`)
WITH r_in2_in1_n1.`order_id` AS v_in2_in1_n1_order_id, r_in2_in1_n1.`region` AS v_in2_in1_n1_region, r_in2_in1_n1.`amount` AS v_in2_in1_n1_amount
WITH v_in2_in1_n1_order_id AS v_in2_n2_order_id, v_in2_in1_n1_region AS v_in2_n2_region, count(v_in2_in1_n1_order_id) AS v_in2_n2_orders
WITH v_in2_n2_region AS v_n3_region, sum(v_in2_n2_orders) AS v_n3_orders
RETURN v_n3_region AS `region`, v_n3_orders AS `orders`
```

`compileQuery` returns `{ target, statement, columns, plan, optimizedPlan, mapping? }` for
graph targets and adds `sql` and `sqlPlan` for SQL. `statement` is the canonical text for
the chosen target; `columns` is the same output column list at every target.

## 3. What each target can express

`targetCapabilities(target)` is the profile the compiler checks. The two graph profiles are
the same; the SQL profile is a superset.

| Capability | SQL | SPARQL / Cypher |
| --- | --- | --- |
| Metric kinds | all ten | `simple`, `ratio`, `derived`, `share`, `conversion` |
| Inner / left / semi joins | yes | yes |
| Filtered aggregate (`FILTER (WHERE …)`, `metricFilters`) | yes | refused |
| `HAVING` | yes | yes |
| Inner grain override (`metricGrain`) | yes | refused |
| Time grains | all | `day`, `month`, `year` |
| Set operations | all | `union` only |
| Window metrics (cumulative, offset, rank, time shift) | yes | refused |
| Aggregate predicates | yes | refused |
| Row expressions and derived dimensions | yes | refused |

`assertTargetSupports` runs before rendering. A refusal is `NL2C_E_NOT_SUPPORTED` with a
detail code and, for feature refusals, the feature name:

| Detail code | When |
| --- | --- |
| `UNKNOWN_TARGET` | the target is not `sql`, `sparql` or `cypher` |
| `TARGET_UNSUPPORTED_METRIC` | the metric kind is outside the profile |
| `TARGET_UNSUPPORTED_FEATURE` | a feature flag is false (`filteredAggregate`, `derivedDimension`, `timeGrain`, `metricGrain`, `medianAggregate`, `window`, `aggregatePredicate`, `maskedColumn`, `setOp`, `planNode`, `expression`, `aggregation`, `groupExpression`) |
| `MISSING_GRAPH_KEY` | a graph query needs a table identity the model does not have |

The profile is data in `packages/core/src/semantic/targets/capabilities.ts`; adding a
capability is editing one object and adding its equivalence test, not editing the renderer.

## 4. Graph mapping and materialisation

A graph target names every table, column and relationship through a `GraphMapping`,
derived from the model by `deriveGraphMapping(model, { iriBase })`:

- table → class IRI `{iriBase}{table}` (RDF) or label `{table}` (Cypher);
- column → property IRI `{iriBase}{table}#{column}` (RDF) or node property `{column}`;
- relationship → object-property IRI `{iriBase}rel/{id}` or edge type `FROM_TO` (and a
  source-column suffix when two relationships share a table pair);
- table identity → `TableDef.key`, or the referenced-side column of relationships when the
  key is not declared.

Two materialisers in `@agentix-e/nl2charts-devkit` turn query rows into the graph those
statements expect: `rowsToTriples(model, rows, mapping)` for RDF and
`rowsToNodesEdges(model, rows, mapping)` for a property graph. Both derive row identity the
same way, skip masked columns and null property values, and refuse missing keys or missing
properties by name.

## 5. MCP: `target` on the metric tools

The MCP server exposes the same compiler. `query_metric` and `explain_metric` take an
optional `target` (`sql` default; `sparql` or `cypher`); `query_metric` also takes `backend`
when more than one registered graph port speaks the target.

```json
{
  "name": "query_metric",
  "arguments": {
    "model": { "name": "shop", "tables": [], "metrics": [] },
    "query": { "metrics": ["orders"], "dimensions": ["region"] },
    "target": "sparql"
  }
}
```

- `query_metric` with `target: 'sql'` returns `{ sql, columns, rows, rowCount, truncated }`
  exactly as before.
- `query_metric` with a graph target compiles the statement and executes it on a registered
  `OntologyDbPort` (`sparql`) or `GraphDbPort` (`cypher`) injected through
  `McpServerOptions.graph.ports`; it returns `{ target, language, statement, columns, rows,
  rowCount }`. The row cap belongs to the graph port; this tool does not open a database.
- `explain_metric` never executes. It returns `{ target, language, statement, capabilities,
  plan, nodeCount, stages, optimize? }` plus `sql`/`optimizedSql` for the SQL target; a
  graph target adds `columns` and `optimizedPlan` when optimization is on. A compile refusal
  arrives as `NL2C_E_NOT_SUPPORTED` with its detail code, exactly as on the library surface.
- `describe_model` returns `{ metrics, dimensions, guide, targets }`, where `targets` holds
  each target's capability profile. Graph targets also carry `missingKeys` (tables with no
  identity) or an `unavailable` refusal when the mapping itself cannot be derived.
- A graph `query_metric` inside a session records a resolved turn whose request is
  `{ language: 'sparql' | 'cypher', statement }`, so a later follow-up sees it in the bounded
  dialogue card.

A graph target with no registered backend of that language is refused as `-32602` with
`no <target> backend is registered`. With two ports of the same language and no `backend`
the refusal says `name a backend: this deployment has ...`; an unknown name lists the
available ones.

## 6. Equivalence and verification

The three renderers are tested for agreement on one fixture (`eval/fixtures/semantic.sql`):
27 questions inside the graph profile run on DuckDB, Oxigraph (RDF triples) and LadybugDB
(property graph) and must return the same canonical rows; 9 questions outside the profile
must be refused by the declared detail code.

```bash
pnpm bench:semantic-targets
```

```
semantic targets sparql: 27/27 matched, 9/9 refused as declared, verdict ok
semantic targets cypher: 27/27 matched, 9/9 refused as declared, verdict ok
```

The command is zero-model-call, writes `eval/out/semantic-targets.json` and exits non-zero on
any mismatch. `test/semantic-targets.test.ts`, `test/semantic-targets-sparql.test.ts` and
`test/semantic-targets-cypher.test.ts` cover every capability cell, every refusal detail code
and the MCP surface with no model calls. `rowsToNodesEdges` shares the mapping rules with
`rowsToTriples`, and the Cypher engine falls back to literal `CREATE` rows for an integral
`DOUBLE` column because LadybugDB 0.14.3 bulk loading misreads that bit pattern — a
regression test covers `[20, 10.5, 5]`.
