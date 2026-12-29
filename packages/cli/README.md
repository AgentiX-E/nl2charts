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
`query_metric`, `explain_metric`, `describe_model`, and the knowledge layer's `explain_mark` and
`explain_lint_rule`. Give it a model and it lists an eighth — the capability the project is named for:

```bash
export NL2CHARTS_API_KEY=…       # or DEEPSEEK_API_KEY, or ZHIPU_API_KEY
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb \
  --llm https://api.deepseek.com/v1 --model deepseek-chat
```

`ask_question` takes a question and returns one read-only statement with its rows. The schema it works
against is read out of the database at startup — SQLite, DuckDB, PostgreSQL and MySQL each answer a
catalog query — so a client can ask without first sending a schema it would have to know. `--llm` is
off by default, and the key is never a flag: a server that spent money because an environment happened
to hold a key would be a surprise invoice.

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
