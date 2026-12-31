# Installation

## Requirements

| Requirement | Version | Why |
| --- | --- | --- |
| Node.js | 20.19+ (22 recommended) | ESM, `AbortSignal`, native test runner |
| pnpm | 10.x | workspace protocol and lockfile format |
| Platform | macOS, Linux, Windows | every driver ships prebuilt binaries for all three |

There is no build toolchain requirement: DuckDB and LadybugDB arrive as prebuilt
native bindings, not as something you compile.

## Drivers are optional, and you choose them

No database product is a dependency of the library. `@agentix-e/nl2charts-node`
declares its drivers as **optional** dependencies, so installing the package does
not install five engines, and importing it does not load one:

| You want | Install | What you get |
| --- | --- | --- |
| DuckDB | `@duckdb/node-api` | `createDuckDbEngine`, via `@agentix-e/nl2charts-node/duckdb` |
| PostgreSQL | `pg` | `createPostgresEngine` |
| MySQL | `mysql2` | `createMysqlEngine` |
| SQLite | nothing | `createSqliteEngine` (Node's built-in `node:sqlite`) |
| embedded Cypher | `lbug` (LadybugDB) | `createCypherEngine`, via `@agentix-e/nl2charts-node/graph` |
| embedded SPARQL | `oxigraph` | `createSparqlEngine`, same subpath |
| any Cypher or SPARQL **server** | nothing | `cypherHttpPort` / `sparqlHttpPort`, via `@agentix-e/nl2charts-node/graph-remote` |

A missing driver is a refusal that names what to do — `NL2C_E_ENGINE_UNAVAILABLE`,
either "add `lbug` as a dependency of the host" or "installed but was never
prepared". `pnpm install` at the repository root installs the optional set, which
is why the suite measures every adapter.

**LadybugDB runs an install script, and the script is what produces the package.**
`lbug`'s published tarball holds `prebuilt/lbugjs-<platform>-<arch>.node` and
`install.js`, and no entry point: `install.js` copies the JS files and the binary into
place. pnpm, from major version ten, runs only allow-listed scripts, so without an
entry the package is present and unusable — `import('lbug')` fails with

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '…/node_modules/lbug/index.mjs'
```

which is a file *inside* a package that is installed. The root `package.json`
therefore lists `lbug` (with `esbuild`) under `pnpm.onlyBuiltDependencies`. The loader
tells the two absences apart by the error text — a path under
`node_modules/<package>/` means the package was found and its install script was not
run — and prints the sentence that can help. DuckDB needs no such entry: its binary is
a separate prebuilt package, not a script.

## From npm

All eleven packages in the `1.1.1` release are published under `@agentix-e` (Apache-2.0, OIDC trusted
publishing with provenance attached to every version), including `@agentix-e/nl2charts-otel`:

```bash
npm install @agentix-e/nl2charts-spec @agentix-e/nl2charts-core @agentix-e/nl2charts-node
npm install @agentix-e/nl2charts-chart          # rendering
npm install @agentix-e/nl2charts-ai             # optional: natural language
npm install @agentix-e/nl2charts-cli            # the `npx @agentix-e/nl2charts-cli mcp --db ...` host
npm install @agentix-e/nl2charts-otel           # optional: OpenTelemetry adapter
```

## From source


```bash
git clone https://github.com/AgentiX-E/nl2charts.git
cd nl2charts
corepack enable
pnpm install
pnpm build
```

Verify the checkout before using it:

```bash
pnpm typecheck        # strict TypeScript, no emit
pnpm test:coverage    # 12,000+ tests, per-package coverage gate
pnpm verify           # everything, including the benchmark
```

`pnpm verify` should end with:

```
coverage gate: 11 packages, all dimensions >= 95%
layering: 11 packages, 0 forbidden edges
platform: PLT1-PLT7 clean
api surface: 1304 symbols across 10 packages, no drift
harness: controls hold (oracle 100%, empty 0%)
```

## Adding the packages to your project

Inside this workspace, depend on them with the workspace protocol:

```json
{
  "dependencies": {
    "@agentix-e/nl2charts-core": "workspace:*",
    "@agentix-e/nl2charts-node": "workspace:*",
    "@agentix-e/nl2charts-chart": "workspace:*"
  }
}
```

Outside the workspace, install the published packages from npm (above), or build and pack a
local checkout when you need an unreleased change:

```bash
pnpm --filter @agentix-e/nl2charts-core build
pnpm --filter @agentix-e/nl2charts-core pack
```

## Choosing packages by runtime

| You are building | Install |
| --- | --- |
| A browser app that runs SQL locally | `core` + `ai` + `@duckdb/duckdb-wasm` |
| A Node service | `core` + `node` (+ `ai` if you want natural language) |
| Only chart rendering | `chart` + `echarts` |
| An MCP server | `mcp` + `core` + `node` |
| A semantic-layer admin tool | `studio` |

The rule is physical, not stylistic: `core`'s root entry bundles in a browser;
everything that imports `node:*` or a native driver lives in `-node` subpaths.

## Troubleshooting

**`Cannot find module '@duckdb/node-api'`** — run `pnpm install` at the
repository root, not inside a package. The workspace hoists the native binding.

**`Nl2ChartsError: NL2C_E_ENGINE_FAILED` on every query** — you are probably
reusing an engine after `close()`. Create one engine per process (or per test
file) and close it once.

**A query returns fewer rows than expected** — the runner caps rows at
`maxRows` (default 10,000) and sets `truncated: true`. Pass `{ limit }` per call
if you need more, up to your own ceiling.

**A legitimate statement is rejected** — the guard is lexical and deliberately
conservative. Open an issue with the statement; each case is added to the
44-statement corpus in `packages/core/test/guard.test.ts` and the decision is
recorded.

Next: [your first chart](03-first-chart.md).
