#!/usr/bin/env node
/**
 * `nl2charts` — the binary this repository did not have.
 *
 * ## Why a host is a package and not a script
 *
 * Every package here is a library, and the layering gate made that airtight in a way nobody had
 * noticed: `mcp` may not import `chart` (its bundle would carry the renderer), no library may import
 * `node` from above `core`, and `node` may not import `mcp`. The consequence was not a style
 * question — it was that **no module in the tree could see a database driver and a server at the same
 * time**, so `createMcpServer` existed and was called only by tests. A capability with no entry point
 * is a claim about the future, and the README described one for several rounds.
 *
 * This package is the missing edge, and it is not a library: it exports nothing a caller should
 * build against, its only job is to wire four things together in the order they must be closed in.
 * The layering gate names it explicitly for that reason (see `FORBIDDEN.cli` in
 * `tools/check-layering.mjs`), rather than relaxing the rule for the packages that have one.
 *
 * ## What it offers
 *
 * One subcommand, `mcp`, which speaks the Model Context Protocol over stdio: newline-delimited
 * JSON-RPC in, responses out. That is the transport every MCP client already speaks, so the product
 * becomes usable from an editor without this repository shipping a client. The tools are the ones the
 * server can answer for the database it was given — `run_sql`, `engine_info`, `query_metric`,
 * `explain_metric` — plus `explain_mark` and `explain_lint_rule` from the knowledge layer, injected
 * here because `mcp` may not import `chart`.
 *
 * ## What it does not offer yet, and why
 *
 * `ask_question` — the capability the project is named for — needs a schema: tables, columns, types
 * and stored values, read out of the database that was opened. No module in the tree reads one today;
 * every arm under `eval/` supplies its own from the corpus. Writing one is a change to `node` (four
 * dialects, four catalog queries) and it is the next item, not a parameter of this one. Until then the
 * server lists the six tools it can answer and not the seventh, which is the same rule `toolsFor`
 * applies to `ask` and `graph`.
 *
 * ## Exit codes
 *
 * `0` the stream ended, `2` the command line is wrong, `1` something failed. A usage error prints to
 * stderr and never opens a connection: a host that opens a database and then rejects its own argument
 * leaves a lock behind for a run that did nothing.
 */
import { pathToFileURL } from 'node:url';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import { knowledgeTables } from '@agentix-e/nl2charts-chart';
import { attachStreams, createMcpServer } from '@agentix-e/nl2charts-mcp';
import { createDuckDbEngine, createMysqlEngine, createPostgresEngine, createSqliteEngine } from '@agentix-e/nl2charts-node';
import { TARGET_SHAPES, parseTarget } from './target.js';
import type { Target } from './target.js';

/** What the usage text says, and the only place these strings are written. */
export const USAGE = `nl2charts — natural language to charts and SQL, over MCP

Usage
  nl2charts mcp --db <target> [--name <server>] [--max-rows <n>]
  nl2charts --help
  nl2charts --version

The mcp subcommand speaks Model Context Protocol over stdio and answers with the tools
this deployment can honour: run_sql, engine_info, query_metric, explain_metric, and the
knowledge layer's explain_mark and explain_lint_rule. ask_question is not listed yet,
because it needs a schema reader this repository does not have.

  --db <target>      ${TARGET_SHAPES}
  --name <server>    The name clients see. Defaults to nl2charts.
  --max-rows <n>     Row cap for every statement. Defaults to the runner's 10000.

Reads newline-delimited JSON-RPC on stdin, writes responses on stdout. Nothing is logged
there, because a log line on that stream is a parse error at the client.
`;

/** How the host reaches the outside world. Injected so a test can be the outside world. */
export interface CliDeps {
  /** The input stream: stdin by default, a generator in a test. */
  readonly input?: AsyncIterable<string | Buffer>;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  /** Opens the engine. Injected for tests; the default builds one from the target. */
  readonly openRunner?: (target: Target, maxRows: number | undefined) => Promise<Runner>;
}

/**
 * The text of whatever was thrown.
 *
 * A function rather than an inline ternary at each catch: `throw 'boom'` is legal JavaScript, and a
 * throw site that is not an `Error` must still reach the user as text. Written twice, the second copy
 * is the one that would drift; written once, both branches are a call a test can make.
 */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One flag's value, or `undefined`. `--db=x` and `--db x` are both accepted. */
function flagOf(argv: readonly string[], name: string): string | undefined {
  const joined = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (joined !== undefined) return joined.slice(name.length + 3);
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return argv[index + 1];
}

/** The row cap, or `undefined` when the flag is absent. A non-positive or non-integer value is refused. */
function maxRowsOf(argv: readonly string[]): number | undefined {
  const raw = flagOf(argv, 'max-rows');
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--max-rows needs a positive integer; got "${raw}"`);
  return value;
}

/**
 * The engine and the runner for a target.
 *
 * Read-only on every branch: the product never writes, and a host that opened a database read-write
 * because it was easier would hand `run_sql` a write path the guard would then have to close instead.
 */
export async function runnerFor(target: Target, maxRows: number | undefined): Promise<Runner> {
  const engine = await (async () => {
    switch (target.kind) {
      case 'duckdb':
        return createDuckDbEngine({ path: target.value, readOnly: target.readOnly });
      case 'sqlite':
        return createSqliteEngine({ path: target.value, readOnly: target.readOnly });
      case 'postgres':
        return createPostgresEngine({ connectionString: target.value, readOnly: target.readOnly });
      case 'mysql':
        return createMysqlEngine({ connectionString: target.value, readOnly: target.readOnly });
    }
  })();
  return createRunner({ engine, ...(maxRows === undefined ? {} : { maxRows }) });
}

/** stdin and stdout, as the stream contract `attachStreams` takes. */
async function* linesOf(stream: AsyncIterable<string | Buffer>): AsyncGenerator<string> {
  for await (const chunk of stream) yield typeof chunk === 'string' ? chunk : chunk.toString('utf8');
}

/**
 * Wire the server to the streams, and close the runner afterwards.
 *
 * The close is in a `finally` and it is not a formality: DuckDB and SQLite hold a file lock, and a
 * host that exited without closing would make the next run fail on a database nobody is using.
 */
async function serve(input: AsyncIterable<string | Buffer>, write: (chunk: string) => void, target: Target, maxRows: number | undefined, name: string, openRunner: NonNullable<CliDeps['openRunner']>): Promise<void> {
  const runner = await openRunner(target, maxRows);
  try {
    // The knowledge layer is injected rather than imported by the server: `mcp` may not depend on
    // `chart`, and this package is the one place that sees both.
    const server = createMcpServer({ runner, name, knowledge: knowledgeTables() });
    await attachStreams(server, linesOf(input), write);
  } finally {
    await runner.close();
  }
}

/**
 * Run one command line and return its exit code.
 *
 * Nothing here calls `process.exit`: the code is returned so the shell is the only thing that ends the
 * process, which is what lets a test read the buffer it wrote.
 */
export async function main(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const stderr = deps.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const env = deps.env ?? process.env;
  const command = argv[0];
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    stdout(USAGE);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    // Read from the environment the build was made in rather than a constant: two places to bump a
    // version is one place that goes stale, and this one would go stale silently.
    stdout(`${env.npm_package_version ?? '0.0.0'}\n`);
    return 0;
  }
  if (command !== 'mcp') {
    stderr(`unknown command "${command}"; the only command is mcp. Try --help.\n`);
    return 2;
  }
  const db = flagOf(argv, 'db');
  if (db === undefined) {
    stderr(`mcp needs --db: ${TARGET_SHAPES}\n`);
    return 2;
  }
  let target: Target;
  let maxRows: number | undefined;
  try {
    target = parseTarget(db);
    maxRows = maxRowsOf(argv);
  } catch (error) {
    stderr(`${reasonOf(error)}\n`);
    return 2;
  }
  const name = flagOf(argv, 'name') ?? 'nl2charts';
  // stdin directly, not readline: readline hands over lines *without* their separator, and
  // `attachStreams` frames messages by the newline. A reader that stripped it would deliver one
  // unparseable buffer for every message a client sent.
  const input = deps.input ?? process.stdin;
  const openRunner = deps.openRunner ?? runnerFor;
  try {
    await serve(input, stdout, target, maxRows, name, openRunner);
    return 0;
  } catch (error) {
    stderr(`${reasonOf(error)}\n`);
    return 1;
  }
}

/**
 * The work, when this module is the entry point; nothing at all when it is being imported.
 *
 * The same shape as `eval/entry.ts`, and for the same reason: a module-scope `if (process.argv[1] …)`
 * is a branch only the process that runs the tool can take, so a coverage report calls it uncovered
 * forever. A guard that *returns* the work keeps both answers to "was this the entry point" a call a
 * test can make.
 */
export function runCli(
  argv1: string | undefined,
  moduleUrl: string,
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> | undefined {
  if (argv1 === undefined) return undefined;
  // `pathToFileURL` rather than a template: a path with a space or a `#` is a path, and string
  // concatenation would turn it into a URL fragment and never match.
  if (pathToFileURL(argv1).href !== moduleUrl) return undefined;
  return main(argv, deps).then((code) => {
    process.exitCode = code;
    return code;
  });
}

runCli(process.argv[1], import.meta.url, process.argv.slice(2));
