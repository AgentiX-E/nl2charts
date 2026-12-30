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

Seven tools, always. `tools/list` is the authority, and each of them can be answered for any database
the host was given:

| Tool | What it does |
| --- | --- |
| `run_sql` | one read-only statement, rows back |
| `engine_info` | engine id, dialect, row cap |
| `query_metric` | compile a metric query against a semantic model to SQL, SPARQL or Cypher, then run it |
| `explain_metric` | the same compilation, with both plans and the target capability profile, without running it |
| `describe_model` | metric and dimension names, target capability profiles, and a readable guide |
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

## The seventh tool: a question in, a statement out

`ask_question` is the capability the project is named for, and it is the one that needs something the
database cannot answer on its own: a model. Two flags turn it on, and both are deliberate.

```bash
export NL2CHARTS_API_KEY=…                      # or DEEPSEEK_API_KEY, or ZHIPU_API_KEY
npx @agentix-e/nl2charts-cli mcp --db sales.duckdb \
  --llm https://api.deepseek.com/v1 --model deepseek-chat
```

- **`--llm` is the consent to spend.** A server that started calling a paid endpoint because the
  environment happened to hold a key would be a surprise invoice, and the difference is invisible from
  `tools/list` until the bill arrives. Off unless given.
- **`--model` has no default**, because a default model is a default vendor by another spelling.
- **`--max-repairs <n>` is the explicit repair opt-in.** The shipped recipe budgets 0 repair turns
  (`SqlRecipe.repairs`; the pooled repair reading did not clear the bar), so a refused statement is
  reported with the engine's diagnosis instead of silently re-asked. Give `--max-repairs 3` to allow
  three repair turns; `0` is the same as omitting the flag.
- **The key is never a flag.** A command line is visible in `ps` and lands in shell history; the key
  comes from the environment under the first of three names that is set.
- The URL is any OpenAI-compatible endpoint, so the provider stays swappable — this is the same
  interface the evaluation arms call, not a second one.

What the server does with the database, before it answers anything:

| Dialect | Catalog read from | Comments | Foreign keys |
| --- | --- | --- | --- |
| SQLite | `sqlite_master`, `pragma_table_info`, `pragma_foreign_key_list` | — | yes |
| DuckDB | `information_schema`, `duckdb_constraints()` | — | parsed from the rendered constraint |
| PostgreSQL | `information_schema.columns`, `pg_constraint` | yes (`col_description`) | yes, paired by `conkey`/`confkey` |
| MySQL | `information_schema.columns`, `key_column_usage` | yes (`column_comment`) | yes |

Three details that are decisions rather than plumbing:

1. **A column with no declared type is reported as `untyped`.** SQLite allows one; calling it `TEXT`
   would tell the model to compare it as text when the column holds whatever was written to it.
2. **The catalog stops at a hundred tables, in name order, and says `truncated`.** Name order is a
   prefix, not a ranking; a reader that returned a hundred tables as if they were the schema would be
   answering a question about the size of the card rather than about the database.
3. **A statement's schema is named in the answer.** `schemaSource` is `server` or `caller`, and
   `schemaTables` is how many tables it held — because the same statement generated from a caller's
   three tables and from the catalog's ninety would otherwise look identical.

A client may still pass `schema` to ask about a subset; that overrides the catalog rather than merging
with it, so a narrowed question cannot quietly grow ninety tables back. An empty array is refused
rather than read as "use yours": a client that meant to pass tables and passed none was about to get an
answer it did not ask for.

**What the catalog is worth, measured.** On BIRD Mini-Dev (run `49345864939`, `deepseek-chat`,
`maxRows = 10000`, 496 evaluated) the catalog arm scored **315/496 = 63.51%** against the shipped
corpus schema's **320/496 = 64.52%**: paired delta +1.01pp, exact McNemar p = 0.5224, verdict
`catalog-sufficient-or-indistinguishable` under the criterion registered before the run. The catalog
arm also sent 30.3% fewer prompt tokens and 33.4% fewer cached tokens per case. The default therefore
stays the server catalog; the corpus's prose comments and humanised labels are not worth a required
input, and caller `schema` remains an opt-in override.

A catalog read that fails does not stop the server. A dialect this reader does not know, or a user
without the privilege to see the catalog, leaves the six tools working and one line on stderr — a host
that refused to start would trade six working tools for a seventh. An empty database is the same case
with a different sentence: no tables, so nothing to ask about.

```
$ nl2charts mcp --db :memory: --llm http://127.0.0.1:9/v1 --model m
catalog: this database has no tables; ask_question is not listed
```

## What it does not do

Nothing writes: every engine is opened read-only and the guard refuses DDL and DML independently of
that. There is no tool that draws a chart — the renderer is in `chart`, which the server may not import
— and no graph tool, because `ask_sparql` and `ask_cypher` are listed only for a deployment that
registered a backend, which this binary does not.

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
