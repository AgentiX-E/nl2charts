# @agentix-e/nl2charts-core

The SQL-first runtime: a lexical guard, query normalization, engine routing and execution.
**No model calls** — this package runs the statements it is given and refuses what it cannot
classify. Most applications install a higher-level package instead.

```bash
npm install @agentix-e/nl2charts-core
```

Subpath exports:

- `@agentix-e/nl2charts-core/guard` — the lexical guard and its refusal codes.
- `@agentix-e/nl2charts-core/normalize` — statement normalization.
- `@agentix-e/nl2charts-core/negotiate` — capability negotiation.
- `@agentix-e/nl2charts-core/semantic` — the semantic-layer metric compiler.
- `@agentix-e/nl2charts-core/conversation` — session turns, their fold and content digests.

The guard refuses rather than rewrites: a banned statement is `NL2C_E_GUARD_REJECTED`, while a
reply that was never a statement is a `shape:` failure on `NL2C_E_ENGINE_FAILED` — two failures
with opposite fixes. See [the safety guide](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/01-concepts.md).

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
