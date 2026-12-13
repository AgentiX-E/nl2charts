# @agentix-e/nl2charts-cli

The host: one command that opens a database, builds a runner, and serves the toolkit over the Model
Context Protocol on stdio.

```bash
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb
```

It accepts a `.duckdb`/`.ddb` file, a `.sqlite`/`.db`/`.sqlite3` file, `:memory:`, a `postgres://`
URL or a `mysql://` URL, and refuses anything else rather than guessing which engine you meant. Every
target except `:memory:` is opened read-only; a statement that writes is refused by the guard with a
named code, not by the connection.

The tools it lists are the ones it can answer for that database: `run_sql`, `engine_info`,
`query_metric`, `explain_metric`, and the knowledge layer's `explain_mark` and `explain_lint_rule`.
`ask_question` is not among them yet — it needs a schema reader this toolkit does not have — so the
server omits it instead of advertising a tool that would fail on every call.

```bash
npx @agentix-e/nl2charts-cli --help
```

Exit codes: `0` when the stream ends, `2` for a command line it cannot honour, `1` for a failure.
A usage error never opens a connection.

See [Running it](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/75-running-the-server.md)
for the engine table, a worked session, and why this package exists at all — no library in the toolkit
is allowed to see a driver and a server at the same time, which is what kept the server unreachable
until now.

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
