# Running it: the server this repository now has

Every package in this repository was a library, and the layering rules made that airtight: `mcp` may
not depend on `chart` (its bundle would carry the renderer), no library above `core` may reach `node`,
and `node` may not reach `mcp`. The rules are right, and their consequence was not a style question —
**no module in the tree could see a database driver and a server at the same time**, so
`createMcpServer` existed, was tested, and was called by nothing but tests. A capability with no entry
point is a claim about the future.

`@agentix-e/nl2charts-cli` is the missing edge. It exports nothing you should build against; its job is
to open an engine, build a runner, construct the server, answer until the stream ends, and close the
store. It is the only package allowed to do that, and `tools/check-layering.mjs` names it.

## One command

```bash
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb
```

That process speaks the Model Context Protocol over stdio: newline-delimited JSON-RPC on stdin,
responses on stdout. Any MCP client that can launch a command can now use it, which is the point of
speaking a protocol instead of shipping a client.

`--db` takes four shapes, and it says which one you gave it rather than guessing:

| Argument | Engine | Notes |
| --- | --- | --- |
| `sales.duckdb`, `sales.ddb` | DuckDB | opened read-only |
| `sales.sqlite`, `sales.db`, `sales.sqlite3` | SQLite | opened read-only |
| `postgres://user:pass@host:5432/db` | PostgreSQL | read-only session |
| `mysql://user:pass@host:3306/db` | MySQL | read-only session |
| `:memory:` | DuckDB | writable, because DuckDB cannot open one read-only |

A scheme wins over a suffix, so `postgres://host/db.sqlite` is a server whose database happens to be
named `.sqlite` — matching the suffix first would open it as a file and report a missing one. Anything
else is refused before a connection is opened:

```text
$ nl2charts mcp --db sales.csv
cannot tell what "sales.csv" is: a .duckdb or .ddb path, a .sqlite/.sqlite3/.db path, :memory:,
postgres://, or mysql://
```

## What it answers

Six tools. `tools/list` is the authority, and each of them can be answered for any database the host
was given:

| Tool | What it does |
| --- | --- |
| `run_sql` | one read-only statement, rows back |
| `engine_info` | engine id, dialect, row cap |
| `query_metric` | compile a metric query against a semantic model, then run it |
| `explain_metric` | the same compilation, with both plans, without running it |
| `explain_mark` | when a series type is the right picture, what it needs, what it invites |
| `explain_lint_rule` | what a lint rule caught and what to change |

The last two are the [knowledge layer](../knowledge/README.md) reaching a consumer. The tables live in
`chart`, `mcp` may not import `chart`, so the host injects them — and a server that was given none
lists neither tool rather than listing one whose every answer is "unknown". That rule is the same one
`ask_question` and the graph tools follow: **a tool is listed only when it can be answered.**

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call",
 "params":{"name":"explain_mark","arguments":{"mark":"boxplot"}}}
```

```json
{"mark":"boxplot",
 "when":"show a distribution as its five numbers per group, one box per group",
 "needs":"`x`, `y`; five numbers per row",
 "pitfall":"A table with one measure per row: the mark reads five numbers per row and a raw result set has one, which is `tuple-columns-missing`."}
```

Those strings are the table's, unchanged. A tool that paraphrased would be a second answer to a
question the library already answers, and the paraphrase is the copy that goes stale.

## What is not there yet

`ask_question` — a question in, a statement out — is not listed. It needs a schema: tables, columns,
types and stored values, read out of the database that was opened. No module reads one today; every arm
under `eval/` supplies its own from the corpus. That is a change to `node` (four dialects, four catalog
queries), not a flag on this one, and until it lands the server lists six tools and not seven.

## Exit codes

`0` when the stream ends, `2` when the command line is wrong, `1` when something failed. A usage error
never opens a connection: opening a DuckDB file locks it, and a run that then rejects its own argument
leaves the lock behind for the next one.

## Where to go next

- [The configuration a caller can see](73-the-configuration-a-caller-can-see.md) — the seventeen levers
  and how a deployment states them
- [What a failure means](74-what-a-failure-means.md) — the three closed sets, and the repair each
  diagnostic carries
- [Bring your own backend](70-bring-your-own-backend.md) — the port a host implements for graphs
