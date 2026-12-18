# Bringing your own backend, and your own host

Two questions arrive together whenever this library is evaluated for a real deployment: *does it
make me use DuckDB, Oxigraph and React?* The answer is no, and it took three rounds of work rather
than a paragraph to make that answer true — the manifest said otherwise, one file was named after a
framework it never imported, and the embedded Cypher engine was an archived project.

This guide is the seam-by-seam account: what is a dependency, what is a port, what is an adapter,
and how to check each claim in your own checkout.

## 1. The three seams

| Seam | Contract | Shipped adapters | What you must supply |
| --- | --- | --- | --- |
| SQL execution | `Engine` — `{id, dialect, streaming, run, close}` | `pg`, `mysql2`, `@duckdb/node-api`, `node:sqlite` (all optional) | a driver, or an `Engine` of your own |
| graph execution, embedded | `CypherDriver` — `Database` + `Connection`; `OxigraphStore` shape for SPARQL | `lbug` (LadybugDB), `oxigraph` (both optional) | a binding, or a `driver` argument |
| graph execution, remote | `GraphDbPort` / `OntologyDbPort` — `{name, schema, cypher/sparql}` | `cypherHttpPort`, `sparqlHttpPort` (`node/graph-remote`) | a URL and a schema |
| presentation | `HostLibraryInjection` — `defineComponent` + `createLibrary` | none; the host's SDK | two functions and five component implementations |

Nothing above names a product in a type. That is the property being claimed, and it is checkable:
`grep -rn "duckdb\|oxigraph\|lbug\|neo4j" packages/*/src` returns adapters and comments, never a
type that a caller has to satisfy with one of those names.

## 2. What the manifest used to say

Until round 344, `@agentix-e/nl2charts-node` declared five engines as hard dependencies:

```jsonc
// before
"dependencies": {
  "@duckdb/node-api": "1.5.6-r.1",
  "mysql2": "3.24.6",
  "pg": "8.13.1",
  "oxigraph": "0.5.13",
  "kuzu": "0.11.3"
}
```

Installing the package installed five engines, and `duckdb.ts` opened with a static
`import { DuckDBInstance } from '@duckdb/node-api'` — so *importing* the package loaded a native
binding you may not have wanted. A host that only wanted Postgres paid for DuckDB, a graph store it
never opened, and an archived graph engine.

The manifest now reads:

```jsonc
// after
"dependencies": {
  "@agentix-e/nl2charts-core": "workspace:*",
  "@agentix-e/nl2charts-spec": "workspace:*"
},
"optionalDependencies": {
  "@duckdb/node-api": "1.5.6-r.1",
  "lbug": "0.14.3",
  "mysql2": "3.24.6",
  "oxigraph": "0.5.13",
  "pg": "8.13.1"
}
```

Three consequences, in order of how often they matter:

- **Importing is free.** Every driver is behind `import()` inside the factory that needs it, so the
  module graph of `import '@agentix-e/nl2charts-node'` contains no native binding.
- **A missing driver is a sentence.** `NL2C_E_ENGINE_UNAVAILABLE` with *"add lbug as a dependency of
  the host"* — the same shape the Cypher drivers refuse in, rather than a module-not-found from three
  frames down.
- **`kuzu` is gone.** Not demoted: removed, because the project it names was archived (next section).

## 3. The Cypher engine: an archived project, and the fork that continues it

Kùzu's company was acquired in October 2025 and its repository was archived; the community fork
**LadybugDB** continues the same code under MIT, and ships a Node binding (`lbug`) whose API is the
one our adapter already spoke — `Database`, `Connection`, `query()`, async `getAll()`, `close()`.

The adapter's coupling is now written down as a contract instead of a module name:

```ts
export interface CypherDriver {
  readonly Database: new (path: string) => CypherDatabase;
  readonly Connection: new (database: CypherDatabase) => CypherConnection;
  readonly id?: string;          // provenance only; the adapter never branches on it
}

const engine = await createCypherEngine({ nodes, edges });                 // LadybugDB
const onKuzu = await createCypherEngine({ nodes, edges, driver: kuzu });   // your binding
```

**What the fork did not change** is the part worth knowing, because a migration is exactly when a
guard gets deleted on the assumption that the new engine fixed the old one's quirks. It did not. Both
engines were run against the same fixtures in round 344:

| Construct | openCypher says | Kùzu 0.11.3 | LadybugDB 0.14.3 |
| --- | --- | --- | --- |
| `MATCH (c:City:Country)` | no node carries both labels → 0 rows | **5 rows** — a union of the labels | **5 rows** — unchanged |
| `substring("Beijing", 0, 3)` | `"Bei"` (0-based) | `""` — 1-based | `""` |
| `id(c)` | the node's identity | `{offset, table}` | `{offset, table}` |
| `RETURN r` (a relationship) | the relationship | `{_src, _dst, _label, _id, …}` | the same keys, in the same order |

So `cypher-limits.ts` still refuses a multi-label pattern by name (`NL2C_E_NOT_SUPPORTED`), and the
conformance suite still pins the other three. The table in that module now carries a column per
engine: a future driver that returns the intersection would fail the suite, which is how the refusal
would learn it had become wrong.

`loadCypherDriver('kuzu')` still exists, and it is not a dependency: it resolves `kuzu` only if the
host installed it, and otherwise refuses with the package name. Reproducing a measurement taken on
the archived engine is a legitimate need; shipping an unmaintained native binding to every user is
not.

## 4. Running on a server instead of inside the process

A store that is not embedded needs no driver at all — it needs a protocol. Two ports cover the two
languages, and both are the same contracts the rest of the pipeline already takes:

```ts
import { cypherHttpPort, sparqlHttpPort } from '@agentix-e/nl2charts-node/graph-remote';

const triples = sparqlHttpPort({
  name: 'fuseki',
  url: 'https://fuseki.example/dataset/query',
  headers: { authorization: `Bearer ${token}` },
  schema: ontologySchema,
  timeoutMs: 20_000,
});

const graph = cypherHttpPort({
  name: 'neo4j',
  url: 'https://neo4j.example/db/neo4j/tx/commit',
  schema: graphSchema,
});
```

- **SPARQL**: the statement is posted as `application/sparql-query`; `SELECT`/`ASK` ask for
  `application/sparql-results+json`, `CONSTRUCT`/`DESCRIBE` for `application/n-triples`. This is the
  SPARQL 1.1 Protocol, so Fuseki, Blazegraph, GraphDB, Neptune, QLever and Stardog are all the same
  code path.
- **Cypher**: `{query}` is posted as JSON, and two answer shapes are read — a plain
  `{columns, rows}` envelope and Neo4j's transactional
  `{results:[{columns, data:[{row}]}]}`. Reading by shape rather than by server is what lets a
  backend nobody wrote an adapter for be measured.
- **Values are decoded by datatype.** `xsd:integer` becomes a number, `xsd:boolean` a boolean, and
  `xsd:double`'s `"NaN"`/`"INF"` become `null`: neither survives JSON and neither is drawable, so the
  cell reads as absent rather than as a string in a column of numbers.

Three guarantees, each of them a test:

1. **The gate runs before the request.** `assertReadOnly` is imported from the embedded adapter, not
   re-implemented, and it runs before the body is built. `sparqlHttpPort(...).sparql('DELETE WHERE {
   ?s ?p ?o }')` rejects with `NL2C_E_GUARD_REJECTED` and a transport whose call counter is still 0.
2. **A refusal is typed.** A non-2xx answer is `NL2C_E_ENGINE_FAILED` with the status and the
   server's own first 300 characters as `detail`; an unreachable host is the same code with *"could
   not be reached"*; a timeout is `NL2C_E_TIMEOUT`.
3. **Nothing is refused on a server's behalf.** The multi-label refusal is *not* applied here: it is
   a fact about the embedded engines, and a Neo4j that reads `(:A:B)` as an intersection would be
   answering correctly.

What the ports do not do: discover your schema. `schema` is an argument, because a store with four
hundred million triples cannot be enumerated and a prompt without a vocabulary produces queries
against names that do not exist.

## 5. SQL: the same shape, already

`Engine` was always an interface — `{id, dialect, streaming, run, close}` — and `createRunner({ engine })`
takes any implementation. What was missing was the same optionality, which is now in place:

```ts
import { createRunner } from '@agentix-e/nl2charts-core';
import { createPostgresEngine } from '@agentix-e/nl2charts-node';

const engine = await createPostgresEngine({ connectionString });   // `pg` optional
const runner = createRunner({ engine });
await runner.sql('select region, sum(amount) from sales group by 1');
```

A database with only an HTTP API is an `Engine` whose `run` posts a query. The guard, the row cap,
the timeout, the abort race, the provenance and the canonical row normalization are the runner's, so
a new backend inherits all of them by implementing one method.

One honest caveat, recorded rather than hidden: `createRunner` guards SQL (`inspectSql`) and caps
rows by rewriting the statement (`withRowLimit`), which is a SQL-shaped assumption. A non-SQL engine
driven through the runner would be guarded by the wrong grammar. Graph statements therefore go
through `node/graph`, whose `run` guards by dialect, and the two entry points are separate on
purpose.

## 6. The host side: `./host`, not `./react`

`packages/openui/src/react.ts` never contained an `import 'react'`. Its whole interface was two
functions the host passes in:

```ts
const contract = createHostLibraryContract({
  defineComponent: (name, props) => hostComponentFor(name, props),
  createLibrary: (components) => hostLibrary(components),
});
contract.prompt;      // rendered from the same component table
contract.signatures;  // what the components were built from
```

The name cost real adoption: a Vue or Svelte team reading the exports table concluded the adapter was
React-only. Round 344 moved the implementation to `host.ts` (`HostLibraryInjection`,
`HostLibraryContract`, `createHostLibraryContract`, `hostAdapter`) and left `react.ts` as a
**deprecated re-export of the same function object**:

```ts
import { createReactLibraryContract } from '@agentix-e/nl2charts-openui/react';
import { createHostLibraryContract } from '@agentix-e/nl2charts-openui/host';

createReactLibraryContract === createHostLibraryContract;   // true — an alias, not a wrapper
```

`hostAdapter(framework, injection)` records which host assembled a contract and branches on nothing,
which is why the five names in `HOST_FRAMEWORKS` (`react`, `vue`, `svelte`, `angular`, `openui`, and
`custom` for anything else) produce byte-identical signatures and prompts — and why `hostAdapter('solid', …)`
is a supported call rather than a type error.

What a host still has to write is the component layer: five specs (`Nl2Chart`, `Nl2Table`,
`MetricCard`, `Narrative`, `Card`) implemented in its own framework, or a projection — A2UI, chat
card, email — which is framework-free and already in this package. The protocol is portable; the
components are the host's, because they are the host's pixels.

Pin `hostContractDigest()` when one host enforces marks, component signatures and error codes
together: it covers all three, while `presentContractHash()` covers the marks alone and stays at
`8184e0b1` when a prop is added. Two session-scoped concerns are separate too: create a fresh
`createHostDataRegistry()` per render session instead of sharing the module-level default across
tenants or bundle copies, and pass `queryRefOrder: 'sorted'` when a host caches `compileChart`'s
derived `queryRef` by row multiset rather than by the exact row order. The `tsconfig.json` path map
now carries `@agentix-e/nl2charts-openui/host` beside the deprecated `/react` alias, so source
resolution in a sibling workspace reaches the canonical entry. `packages/openui/README.md` states
the embed-from-source recipe, required peers and the contract export list, and a package test
asserts every listed export exists.

## 7. Verifying this in your checkout

```bash
pnpm test packages/node packages/openui    # the adapters and the injected library
npx tsc -p tsconfig.json --noEmit          # the seams are typed, so this is the compile-time check
pnpm gate:layering                         # core must not learn about a driver
```

The tests that carry the claims above:

| Claim | Test |
| --- | --- |
| no source file imports a UI framework | `packages/openui/test/host.test.ts` — scans `src/` |
| the React name is the host name | same file — `toBe`, not `toEqual` |
| a driver can be injected, and only the driver is used | `packages/node/test/graph-drivers.test.ts` |
| a missing driver names the package | same file — `loadCypherDriver('kuzu')` |
| a refused statement produces zero requests | `packages/node/test/graph-remote.test.ts` |
| both SPARQL answer shapes and both Cypher answer shapes | same file |
| the embedded engines' quirks are measured, not assumed | `packages/node/test/graph-conformance.test.ts` + `cypher-limits.ts` |

## 8. What this does not claim

- **Not zero-configuration.** A remote store needs a schema; an embedded store needs its driver
  installed. "Any backend" means any backend *whose protocol or binding you can name*, not any
  backend without work.
- **Not dialect-identical.** Two openCypher engines can disagree (the table in §3 is one such
  disagreement, and `cypherUnsupported` names another — `(:A)-[:T]->(:B)` where `T` has two endpoint
  pairs needed a loader fix, not a guard). Moving to a new engine means re-reading that table.
- **Not a guarantee about your server's guard.** The read-only gate is lexical and runs on the
  statement text. Pair it with a read-only account, a row cap and a timeout, as
  [USAGE](../USAGE.md) says in §9.
