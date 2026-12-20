# @agentix-e/nl2charts-node

Node-only bindings for the nl2charts runtime: SQL engines, graph engines, filesystem access and the
file cache. The core runtime is environment-agnostic; this is the package that gives it concrete
engines on Node.

```bash
npm install @agentix-e/nl2charts-node
```

**No database is a dependency.** Every driver below is declared under `optionalDependencies` and
loaded with `import()` at first use, so installing this package installs no engine, and importing it
loads none. A missing driver refuses with `NL2C_E_ENGINE_UNAVAILABLE` and the package name to
install.

| Subpath | What it is | Optional driver |
| --- | --- | --- |
| `@agentix-e/nl2charts-node` | SQL connectors, connector metadata, `readCatalog` | `pg`, `mysql2`, `@duckdb/node-api` |
| `@agentix-e/nl2charts-node/duckdb` | the native DuckDB engine | `@duckdb/node-api` |
| `@agentix-e/nl2charts-node/sqlite` | the built-in SQLite engine | none (Node's `node:sqlite`) |
| `@agentix-e/nl2charts-node/cache` | the file cache over query results | none |
| `@agentix-e/nl2charts-node/graph` | embedded SPARQL and Cypher engines | `oxigraph`, `lbug` (LadybugDB) |
| `@agentix-e/nl2charts-node/graph-remote` | the same two ports over HTTP — any SPARQL or Cypher server | none at all |

## Reading the catalog

`readCatalog` asks the open database what it holds: tables, views, columns with the engine's own type
spelling, column comments where the catalog stores them, and foreign keys as `parent.child` join hints.
It reads through the `Runner`, so every statement is a `select` and the row cap bounds a table with ten
thousand columns as well as a hostile one.

```ts
import { readCatalog } from '@agentix-e/nl2charts-node';

const { tables, truncated } = await readCatalog(runner);   // one schema, at most 100 tables
```

| Dialect | Read from | Comments | Foreign keys |
| --- | --- | --- | --- |
| SQLite | `sqlite_master`, `pragma_table_info`, `pragma_foreign_key_list` | — | yes |
| DuckDB | `information_schema`, `duckdb_constraints()` | — | parsed from the rendered constraint |
| PostgreSQL | `information_schema.columns`, `pg_constraint` | yes | yes, paired by `conkey`/`confkey` |
| MySQL | `information_schema.columns`, `key_column_usage` | yes | yes |

Two facts the reader refuses to improve on: a column with no declared type is reported as `untyped`
rather than guessed at, and a constraint whose text cannot be parsed exactly produces no hint at all —
a join hint that is wrong is worse than none, because the model will use it. The cap is a prefix in name
order and the result says `truncated`, rather than presenting a hundred tables as the schema.

## The embedded Cypher engine is LadybugDB

Kùzu was archived in October 2025 after its company was acquired, so this package no longer depends
on it. The default is **LadybugDB** (`lbug`), the community fork that continued the same code under
MIT, and the adapter did not change: a `CypherDriver` is two constructors and five methods.

```ts
import { createCypherEngine, loadCypherDriver } from '@agentix-e/nl2charts-node/graph';

const engine = await createCypherEngine({ nodes, edges });                     // LadybugDB
const injected = await createCypherEngine({ nodes, edges, driver: myDriver });  // any binding
```

`loadCypherDriver('kuzu')` resolves the archived engine only if the host installed it — reproducing
an old measurement is a legitimate need; shipping an unmaintained native binding to every user is
not.

## A backend that is not embedded needs no driver

```ts
import { cypherHttpPort, sparqlHttpPort } from '@agentix-e/nl2charts-node/graph-remote';

const graph = cypherHttpPort({ name: 'neo4j', url, schema });
const triples = sparqlHttpPort({ name: 'fuseki', url, schema });
```

Both are `GraphDbPort` / `OntologyDbPort`, both run the read-only gate *before* building a request
(a refused statement produces zero traffic), and both read answers by shape rather than by server —
a plain `{columns, rows}` envelope or Neo4j's transactional one for Cypher, the SPARQL 1.1 results
format or N-Triples for SPARQL.

## Install notes

`lbug` copies its prebuilt native binding during `install`, and pnpm 10 runs only allow-listed
scripts — a pnpm workspace needs `lbug` in `pnpm.onlyBuiltDependencies`. npm and yarn run it by
default.

Integration tests run against real engines, not mocks. See the
[installation guide](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/02-installation.md)
and [bringing your own backend](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/70-bring-your-own-backend.md).

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
