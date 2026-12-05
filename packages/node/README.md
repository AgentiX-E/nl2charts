# @agentix-e/nl2charts-node

Node-only bindings for the nl2charts runtime: native DuckDB, SQLite, PostgreSQL and MySQL
drivers, filesystem access and the file cache. The core runtime is environment-agnostic; this
is the package that gives it concrete engines on Node.

```bash
npm install @agentix-e/nl2charts-node
```

Subpath exports:

- `@agentix-e/nl2charts-node/duckdb` — the native DuckDB binding.
- `@agentix-e/nl2charts-node/sqlite` — the SQLite binding.
- `@agentix-e/nl2charts-node/cache` — the file cache.

Integration tests run against real engines, not mocks. See the
[installation guide](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/02-installation.md)
for driver requirements.

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
