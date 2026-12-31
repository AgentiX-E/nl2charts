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
 * `explain_metric`, `describe_model` — plus `explain_mark` and `explain_lint_rule` from the knowledge layer, injected
 * here because `mcp` may not import `chart`.
 *
 * ## The seventh tool, and the two things it needs
 *
 * `ask_question` is the capability the project is named for, and it was the last to arrive because
 * it needs two things no library could supply: a schema, read out of the database that was opened
 * (four dialects, four statements — `packages/node/src/catalog.ts`), and a model, which is an
 * endpoint the deployment names with `--llm` and a key it exports. A deployment that gives neither
 * gets six tools, which is the same rule `toolsFor` applies to `ask`, `graph` and `knowledge`: a
 * tool the server cannot answer is not listed.
 *
 * A catalog read that fails does not stop the server. The six tools still answer, and the failure is
 * one line on stderr — a host that refused to start would trade six working tools for a seventh.
 *
 * ## Exit codes
 *
 * `0` the stream ended, `2` the command line is wrong, `1` something failed. A usage error prints to
 * stderr and never opens a connection: a host that opens a database and then rejects its own argument
 * leaves a lock behind for a run that did nothing.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import { knowledgeTables } from '@agentix-e/nl2charts-chart';
import { askQuestion, attachStreams, createMcpServer } from '@agentix-e/nl2charts-mcp';
import type { AskOptions, ToolFailure } from '@agentix-e/nl2charts-mcp';
import { createDuckDbEngine, createMysqlEngine, createPostgresEngine, createSqliteEngine } from '@agentix-e/nl2charts-node';
import { askOptionsFor, endpointOf, providerFor } from './ask.js';
import type { ProviderFactory } from './ask.js';
import type { Endpoint } from './ask.js';
import { cacheDirOf, createJsonlConversationStore, listSessions, sessionsDirOf } from './journal.js';
import { TARGET_SHAPES, parseTarget } from './target.js';

declare const __PACKAGE_VERSION__: string;
import type { Target } from './target.js';

/** What the usage text says, and the only place these strings are written. */
export const USAGE = `nl2charts — natural language to charts and SQL, over MCP

Usage
  nl2charts mcp --db <target> [--name <server>] [--max-rows <n>]
                [--max-repairs <n>] [--llm <base-url> --model <name>]
  nl2charts ask --db <target> --question <text> --llm <base-url> --model <name>
                [--session <id>] [--max-rows <n>] [--max-repairs <n>]
  nl2charts ask --session
  nl2charts ask --clear-session <id>
  nl2charts --help
  nl2charts --version

The mcp subcommand speaks Model Context Protocol over stdio and answers with the tools
this deployment can honour: run_sql, engine_info, query_metric, explain_metric, describe_model, and the
knowledge layer's explain_mark and explain_lint_rule. With --llm it also lists
ask_question, against the catalog it reads from the database at startup.

The ask subcommand answers one question and prints the JSON payload (the SQL, the columns,
the rows and the repair record). With --session the turn is appended to a JSONL journal under
the cache directory (sessions/<id>.jsonl), so a follow-up has the previous turns to resolve.

  --db <target>      ${TARGET_SHAPES}
  --question <text>  The question, in the user's own words.
  --session <id>     Append this turn to that session's journal; with no value, list session ids.
  --clear-session <id>  Remove one session journal.
  --name <server>    The name clients see. Defaults to nl2charts.
  --max-rows <n>     Row cap for every statement. Defaults to the runner's 10000.
  --max-repairs <n>  Repair turns after a statement the engine refused. Defaults to the
                     shipped recipe's 0; give 3 to let ask_question re-ask the model.
  --llm <base-url>   An OpenAI-compatible endpoint, e.g. https://api.deepseek.com/v1.
                     Off unless given: a server that called a paid endpoint because the
                     environment held a key would be a surprise invoice.
  --model <name>     The model to ask. Required with --llm, and there is no default,
                     because a default model is a default vendor.

The key is read from NL2CHARTS_API_KEY, DEEPSEEK_API_KEY or ZHIPU_API_KEY, the first one
set. It is never a flag: a command line is visible in ps and in shell history.
NL2CHARTS_CACHE_DIR (or XDG_CACHE_HOME) moves the session journal.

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
  /**
   * Builds the model client from an endpoint. Injected so a test can answer instead of the network —
   * the only thing in this host that leaves the process, and therefore the only seam that has to
   * exist for a test to exercise `ask_question` end to end.
   */
  readonly provider?: ProviderFactory;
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

/** The repair budget, or `undefined` when the flag is absent. Zero is a value: no repair turns. */
function maxRepairsOf(argv: readonly string[]): number | undefined {
  const raw = flagOf(argv, 'max-repairs');
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`--max-repairs needs a non-negative integer; got "${raw}"`);
  }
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
async function serve(input: AsyncIterable<string | Buffer>, write: (chunk: string) => void, target: Target, name: string, endpoint: Endpoint | undefined, openRunner: NonNullable<CliDeps['openRunner']>, maxRows: number | undefined, maxRepairs: number | undefined, makeProvider: ProviderFactory, warn: (chunk: string) => void): Promise<void> {
  const runner = await openRunner(target, maxRows);
  try {
    const ask = await askFor(runner, endpoint, makeProvider, maxRepairs, warn);
    // The knowledge layer is injected rather than imported by the server: `mcp` may not depend on
    // `chart`, and this package is the one place that sees both.
    const server = createMcpServer({ runner, name, knowledge: knowledgeTables(), ...(ask === undefined ? {} : { ask }) });
    await attachStreams(server, linesOf(input), write);
  } finally {
    await runner.close();
  }
}

/**
 * The question tool, when the deployment asked for one.
 *
 * Not every failure here is a failure of the deployment: a catalog read can meet a database whose
 * dialect this reader does not know, or a user without the privilege to see the catalog, and in both
 * cases the six tools that do not need a schema still work. So the error is reported and the server
 * starts without the seventh, rather than the process exiting with 1 over a capability it never
 * promised.
 */
async function askFor(
  runner: Runner,
  endpoint: Endpoint | undefined,
  makeProvider: ProviderFactory,
  maxRepairs: number | undefined,
  warn: (chunk: string) => void,
): Promise<AskOptions | undefined> {
  if (endpoint === undefined) return undefined;
  const resolved = await askOptionsFor(runner, endpoint, makeProvider, maxRepairs);
  if ('error' in resolved) {
    warn(`catalog: ${resolved.error}; ask_question is not listed\n`);
    return undefined;
  }
  // An empty catalog is not an error the reader can report — every dialect's query succeeds on an
  // empty database — but it is a deployment that cannot answer a question, so it is said out loud.
  if (resolved.ask.schema !== undefined && resolved.ask.schema.length === 0) {
    warn('catalog: this database has no tables; ask_question is not listed\n');
    return undefined;
  }
  return resolved.ask;
}

/** How a command line asked for a session: absent, list mode, or an id. */
type SessionChoice = { readonly kind: 'none' } | { readonly kind: 'list' } | { readonly kind: 'id'; readonly id: string };

/** `--session <id>`; `--session` with no value (or `--session=`) is list mode. */
function sessionOf(argv: readonly string[]): SessionChoice {
  const joined = argv.find((arg) => arg.startsWith('--session='));
  if (joined !== undefined) {
    const value = joined.slice('--session='.length).trim();
    return value.length === 0 ? { kind: 'list' } : { kind: 'id', id: value };
  }
  const index = argv.indexOf('--session');
  if (index === -1) return { kind: 'none' };
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) return { kind: 'list' };
  return { kind: 'id', id: next };
}

function isToolFailure(value: Record<string, unknown> | ToolFailure): value is ToolFailure {
  return typeof (value as ToolFailure).code === 'number' && typeof (value as ToolFailure).message === 'string';
}

/** The message plus the named detail code a client branches on, when the failure carries one. */
function failureText(failed: ToolFailure): string {
  const detail = (failed.data as { code?: unknown } | undefined)?.code;
  return typeof detail === 'string' ? `${failed.message} [${detail}]` : failed.message;
}

/**
 * `nl2charts ask`: one question in, one JSON payload out.
 *
 * The pipeline is the same one `ask_question` answers over MCP, so the two surfaces cannot
 * disagree about the prompt, the guard or the repair budget. The session journal is the CLI's own
 * `ConversationStore` over files: a host may read, diff or delete it.
 */
async function askCommand(
  argv: readonly string[],
  deps: CliDeps,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const sessions = sessionsDirOf(cacheDirOf(env));
  const clear = flagOf(argv, 'clear-session');
  if (argv.some((arg) => arg === '--clear-session' || arg.startsWith('--clear-session='))) {
    if (clear === undefined || clear.startsWith('--')) {
      stderr('--clear-session needs a session id\n');
      return 2;
    }
    try {
      await createJsonlConversationStore(sessions).clear(clear);
    } catch (error) {
      stderr(`${reasonOf(error)}\n`);
      return 2;
    }
    return 0;
  }
  const session = sessionOf(argv);
  if (session.kind === 'list') {
    for (const id of listSessions(sessions)) stdout(`${id}\n`);
    return 0;
  }
  const question = flagOf(argv, 'question');
  if (question === undefined || question.trim().length === 0) {
    stderr('ask needs --question: the question, in the user\'s own words\n');
    return 2;
  }
  const db = flagOf(argv, 'db');
  if (db === undefined) {
    stderr(`ask needs --db: ${TARGET_SHAPES}\n`);
    return 2;
  }
  let target: Target;
  let maxRows: number | undefined;
  let maxRepairs: number | undefined;
  try {
    target = parseTarget(db);
    maxRows = maxRowsOf(argv);
    maxRepairs = maxRepairsOf(argv);
  } catch (error) {
    stderr(`${reasonOf(error)}\n`);
    return 2;
  }
  const choice = endpointOf({ llm: flagOf(argv, 'llm'), model: flagOf(argv, 'model') }, env as Record<string, string | undefined>);
  if (choice.kind !== 'ready') {
    stderr(
      choice.kind === 'refused'
        ? `${choice.reason}\n`
        : 'ask needs --llm and --model: a question is answered by a model, and none is configured\n',
    );
    return 2;
  }
  const openRunner = deps.openRunner ?? runnerFor;
  try {
    const runner = await openRunner(target, maxRows);
    try {
      const resolved = await askOptionsFor(runner, choice.endpoint, deps.provider ?? providerFor, maxRepairs);
      if ('error' in resolved) {
        stderr(`catalog: ${resolved.error}\n`);
        return 1;
      }
      const payload = await askQuestion(
        {
          runner,
          ask: { ...resolved.ask, conversation: { store: createJsonlConversationStore(sessions) } },
        },
        { question, ...(session.kind === 'id' ? { sessionId: session.id } : {}) },
      );
      if (isToolFailure(payload)) {
        stderr(`${failureText(payload)}\n`);
        return 1;
      }
      stdout(`${JSON.stringify(payload)}\n`);
      return 0;
    } finally {
      await runner.close();
    }
  } catch (error) {
    stderr(`${reasonOf(error)}\n`);
    return 1;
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
    // Inlined from this package's manifest at build time (`tsup.config.ts`): one place to bump a
    // version, and the binary reports the version it was published with. `npm_package_version`
    // cannot answer this — npm sets it for lifecycle scripts, not for an installed bin, so the
    // 1.1.0 binary printed `0.0.0` when run through `node_modules/.bin`.
    stdout(`${__PACKAGE_VERSION__}\n`);
    return 0;
  }
  if (command === 'ask') {
    return askCommand(argv, deps, stdout, stderr, env);
  }
  if (command !== 'mcp') {
    stderr(`unknown command "${command}"; the commands are mcp and ask. Try --help.\n`);
    return 2;
  }
  const db = flagOf(argv, 'db');
  if (db === undefined) {
    stderr(`mcp needs --db: ${TARGET_SHAPES}\n`);
    return 2;
  }
  let target: Target;
  let maxRows: number | undefined;
  let maxRepairs: number | undefined;
  try {
    target = parseTarget(db);
    maxRows = maxRowsOf(argv);
    maxRepairs = maxRepairsOf(argv);
  } catch (error) {
    stderr(`${reasonOf(error)}\n`);
    return 2;
  }
  const name = flagOf(argv, 'name') ?? 'nl2charts';
  // Resolved before the runner is opened, for the reason the exit codes name: a host that opened a
  // database and then rejected its own argument leaves a lock behind for a run that did nothing.
  const choice = endpointOf(
    { llm: flagOf(argv, 'llm'), model: flagOf(argv, 'model') },
    env as Record<string, string | undefined>,
  );
  if (choice.kind === 'refused') {
    stderr(`${choice.reason}\n`);
    return 2;
  }
  const endpoint = choice.kind === 'ready' ? choice.endpoint : undefined;
  // stdin directly, not readline: readline hands over lines *without* their separator, and
  // `attachStreams` frames messages by the newline. A reader that stripped it would deliver one
  // unparseable buffer for every message a client sent.
  const input = deps.input ?? process.stdin;
  const openRunner = deps.openRunner ?? runnerFor;
  try {
    await serve(input, stdout, target, name, endpoint, openRunner, maxRows, maxRepairs, deps.provider ?? providerFor, stderr);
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
function isEntryPoint(argv1: string, moduleUrl: string): boolean {
  try {
    // npm installs a `bin` as a symlink under `node_modules/.bin`, and Node keeps `process.argv[1]`
    // as the link path while `import.meta.url` is the real path of the module. Comparing the two as
    // URLs therefore never matched through a bin link, and the 1.1.0 binary exited 0 silently.
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    // A virtual path in a test, or the CJS bundle where `import.meta.url` is empty, has no
    // realpath; fall back to comparing the URLs so a direct invocation still runs.
    return pathToFileURL(argv1).href === moduleUrl;
  }
}

export function runCli(
  argv1: string | undefined,
  moduleUrl: string,
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> | undefined {
  if (argv1 === undefined) return undefined;
  if (!isEntryPoint(argv1, moduleUrl)) return undefined;
  return main(argv, deps).then((code) => {
    process.exitCode = code;
    return code;
  });
}

runCli(process.argv[1], import.meta.url, process.argv.slice(2));
