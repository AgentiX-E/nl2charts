/**
 * The host, end to end: a command line in, JSON-RPC out, a database opened and closed.
 *
 * ## What these tests are for
 *
 * `createMcpServer` had tests and no caller for several rounds, so every one of them asserted that the
 * server behaved when a test constructed it. What none of them could assert is that the product has a
 * process which does it — and the first run of this binary found two defects that no unit test could
 * see: DuckDB refuses `:memory:` in read-only mode, and readline hands over lines *without* their
 * separator, so a reader built on it delivers one buffer that no frame decoder can split.
 *
 * So the tests below drive `main()` with a real engine where they can and a scripted one where they
 * cannot, and assert the things a user would notice: which tools are listed, that the answer is the
 * answer, that a refusal is a refusal, and that the store is closed on the way out.
 */
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { knowledgeTables } from '@agentix-e/nl2charts-chart';
import type { Runner } from '@agentix-e/nl2charts-core';
import { USAGE, main, reasonOf, runCli, runnerFor } from '../src/main.js';
import type { CliDeps } from '../src/main.js';

/**
 * The version the published binary must report. It is read from the package manifest rather than
 * typed here, because the manifest is the file the release bumps; a literal in this test would pass
 * after a bump and pin the binary to a stale number.
 */
const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** A run whose stdout and stderr were captured, and whose lines are parsed for it. */
interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly messages: readonly { id?: number; result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } }[];
}

/** One command line, with the streams the test supplies. */
async function run(argv: readonly string[], deps: Omit<CliDeps, 'stdout' | 'stderr'> = {}): Promise<Run> {
  let out = '';
  let err = '';
  const code = await main(argv, {
    ...deps,
    stdout: (chunk) => { out += chunk; },
    stderr: (chunk) => { err += chunk; },
  });
  // On the `mcp` stream every line must parse: a log line there is a parse error at the client, which
  // is the failure mode this repository would otherwise discover from a user's issue. The other
  // commands print prose by design, so only that stream is parsed.
  const speaks = argv[0] === 'mcp';
  const messages = speaks && out.trim() !== ''
    ? out.trim().split('\n').map((line) => JSON.parse(line) as Run['messages'][number])
    : [];
  return { code, out, err, messages };
}

/** A client's frames, as a stream: the transport the server was written for. */
async function* frames(...requests: readonly Record<string, unknown>[]): AsyncGenerator<string> {
  for (const request of requests) yield `${JSON.stringify(request)}\n`;
}

/** One `tools/call`, as a client sends it. */
const call = (id: number, name: string, args: Record<string, unknown>): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

/** The payload a tool answered with, parsed back out of the MCP content envelope. */
function payloadOf(message: Run['messages'][number] | undefined): Record<string, unknown> {
  const content = (message?.result as { content?: { text?: string }[] } | undefined)?.content;
  return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

/**
 * A database with three rows in it, and an answer that counts them.
 *
 * The file is real: the catalog reader walks `sqlite_master` and the `pragma` tables, and a stubbed
 * catalog would be the belief this round is trying to test rather than the fact.
 */
const directory = mkdtempSync(join(tmpdir(), 'nl2charts-cli-main-'));
const ordersFile = join(directory, 'orders.sqlite');
const seed = new DatabaseSync(ordersFile);
seed.exec(`
  create table customers (id integer primary key, name text not null);
  create table orders (id integer primary key, customer_id integer references customers(id), total real);
  insert into customers values (1, 'ada'), (2, 'grace');
  insert into orders values (1, 1, 10.0), (2, 2, 20.0), (3, 1, 30.0);
`);
seed.close();

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** A model that answers with a fixed statement: the only external party in a host test. */
function scripted(statements: readonly string[]): LlmProvider {
  let next = 0;
  return {
    id: 'scripted',
    model: 'scripted-1',
    async complete() {
      const text = statements[Math.min(next, statements.length - 1)] ?? '';
      next += 1;
      return { text, model: 'scripted-1' };
    },
  };
}

describe('the command line', () => {
  it('prints its usage when asked, and offers exactly one command', async () => {
    const result = await run(['--help']);
    expect(result.code).toBe(0);
    expect(result.out).toBe(USAGE);
    expect(result.out).toContain('nl2charts mcp --db <target>');
    // The seventh tool is described by what turns it on, not by its absence: the catalog is read by
    // the host and the model is named on the command line, and a usage text that said neither would
    // leave a user with six tools and no sentence explaining why.
    expect(result.out).toContain('With --llm it also lists');
    expect(result.out).toContain('NL2CHARTS_API_KEY');
    expect((await run([])).out).toBe(USAGE);
    expect((await run(['help'])).out).toBe(USAGE);
  });

  it('prints the version of the package it was built from, not an npm lifecycle variable', async () => {
    // `npm_package_version` is set for lifecycle scripts and for nothing else. The 1.1.0 binary,
    // run through `node_modules/.bin/nl2charts --version`, printed `0.0.0` because that variable is
    // absent there; the version is bundled from this package's manifest at build time instead.
    const result = await run(['--version'], { env: { npm_package_version: '9.9.9' } });
    expect(result.out).toBe(`${VERSION}\n`);
    expect((await run(['--version'], { env: {} })).out).toBe(`${VERSION}\n`);
    expect((await run(['-v'])).out).toBe(`${VERSION}\n`);
  });

  it('refuses a command it does not have, naming the one it does', async () => {
    const result = await run(['serve']);
    expect(result.code).toBe(2);
    expect(result.err).toBe('unknown command "serve"; the commands are mcp and ask. Try --help.\n');
  });

  it('refuses mcp without a database before it opens anything', async () => {
    let opened = 0;
    const result = await run(['mcp'], { openRunner: async () => { opened += 1; throw new Error('never'); } });
    expect(result.code).toBe(2);
    expect(result.err).toContain('mcp needs --db');
    // The count is the assertion: a usage error that opened a connection would leave a lock behind for
    // a run that did nothing.
    expect(opened).toBe(0);
  });

  it('refuses a target it cannot place, and a row cap that is not one', async () => {
    const unknown = await run(['mcp', '--db', 'sales.csv']);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('cannot tell what "sales.csv" is');
    const cap = await run(['mcp', '--db', ':memory:', '--max-rows', '0']);
    expect(cap.code).toBe(2);
    expect(cap.err).toContain('--max-rows needs a positive integer; got "0"');
    const fraction = await run(['mcp', '--db', ':memory:', '--max-rows', '2.5']);
    expect(fraction.code).toBe(2);
    expect(fraction.err).toContain('positive integer');
    const negative = await run(['mcp', '--db', ':memory:', '--max-repairs', '-1']);
    expect(negative.code).toBe(2);
    expect(negative.err).toBe('--max-repairs needs a non-negative integer; got "-1"\n');
    const partial = await run(['mcp', '--db', ':memory:', '--max-repairs', '1.5']);
    expect(partial.code).toBe(2);
    expect(partial.err).toBe('--max-repairs needs a non-negative integer; got "1.5"\n');
  });

  it('takes a flag in either spelling', async () => {
    // `--db=x` is the form a shell line usually ends up with; `--db x` is the form a person types.
    const result = await run(['mcp', '--db=:memory:', '--max-rows=1'], {
      input: frames(call(1, 'run_sql', { sql: 'select * from range(5) as t(i)' })),
    });
    expect(result.code).toBe(0);
    expect(payloadOf(result.messages[0]).rows).toHaveLength(1);
  });

  it('writes to the real streams when none were injected', async () => {
    // The two defaults are what the binary actually does, so they are exercised through a spy rather
    // than left to the one process nobody runs in a test.
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await main(['--version'], { env: {} })).toBe(0);
      expect(await main(['bogus'])).toBe(2);
      expect(out).toHaveBeenCalledWith(`${VERSION}\n`);
      expect(err).toHaveBeenCalledWith('unknown command "bogus"; the commands are mcp and ask. Try --help.\n');
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('reports a throw that is not an Error as text, rather than as `[object Object]`', () => {
    // `throw 'boom'` is legal and a host that lost it would print nothing at all. The branch lives in
    // one function so both of its answers are testable here rather than being an unreachable ternary.
    expect(reasonOf(new Error('the engine refused'))).toBe('the engine refused');
    expect(reasonOf('boom')).toBe('boom');
    expect(reasonOf({ code: 7 })).toBe('[object Object]');
  });

  it('reports a failure to open as exit 1, with the reason on stderr', async () => {
    const result = await run(['mcp', '--db', ':memory:'], {
      openRunner: async () => { throw new Error('native binding missing'); },
    });
    expect(result.code).toBe(1);
    expect(result.err).toBe('native binding missing\n');
    expect(result.out).toBe('');
  });
});

describe('the server a client gets', () => {
  it('answers initialize, lists six tools, and runs a statement', async () => {
    const result = await run(['mcp', '--db', ':memory:'], {
      input: frames(
        { jsonrpc: '2.0', id: 1, method: 'initialize' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        call(3, 'run_sql', { sql: 'select 41 + 1 as n' }),
      ),
    });
    expect(result.code).toBe(0);
    expect((result.messages[0]?.result as { protocolVersion?: string }).protocolVersion).toBe('2025-06-18');
    const listed = (result.messages[1]?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(listed).toEqual(['run_sql', 'engine_info', 'query_metric', 'explain_metric', 'describe_model', 'explain_mark', 'explain_lint_rule']);
    expect(payloadOf(result.messages[2]).rows).toEqual([{ n: 42 }]);
  });

  it('answers the knowledge tools with the tables verbatim, not a paraphrase', async () => {
    const tables = knowledgeTables();
    const boxplot = tables.marks.find((entry) => entry.mark === 'boxplot');
    const rule = tables.rules.find((entry) => entry.rule === 'tuple-columns-missing');
    const result = await run(['mcp', '--db', ':memory:'], {
      input: frames(
        call(1, 'explain_mark', { mark: 'boxplot' }),
        call(2, 'explain_lint_rule', { rule: 'tuple-columns-missing' }),
      ),
    });
    // Equality rather than `toContain`: a tool that rewrote the sentence would be a second answer to a
    // question the library already answers, and the rewrite is the copy that goes stale.
    expect(payloadOf(result.messages[0])).toEqual({
      mark: 'boxplot',
      when: boxplot?.when,
      needs: '`x`, `y`; five numbers per row',
      pitfall: boxplot?.pitfall,
    });
    expect(payloadOf(result.messages[1])).toEqual({
      rule: 'tuple-columns-missing',
      catches: rule?.catches,
      fix: rule?.fix,
    });
  });

  it('names the whole set when a caller asks about a mark that does not exist', async () => {
    const result = await run(['mcp', '--db', ':memory:'], {
      input: frames(call(1, 'explain_mark', { mark: 'boxplt' })),
    });
    const error = result.messages[0]?.error;
    expect(error?.code).toBe(-32602);
    expect(error?.message).toBe('unknown mark "boxplt"; this deployment knows 22 marks');
    // A wrong guess at the nearest name costs a caller a second call with the wrong word; the set is
    // one field and it is the answer to "what could I have meant".
    expect((error?.data as { known: string[] }).known).toContain('boxplot');
  });

  it('lists ask_question when a model is named, and answers it from the catalog it read', async () => {
    // The capability the project is named for, from the binary: no schema argument, because the host
    // read one out of the database before it started serving.
    const result = await run(
      ['mcp', '--db', ordersFile, '--llm', 'http://127.0.0.1:9/v1', '--model', 'scripted'],
      {
        env: { NL2CHARTS_API_KEY: 'k' },
        provider: () => scripted(['select count(*) as n from orders']),
        input: frames(
          { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          call(2, 'ask_question', { question: 'How many orders are there?' }),
        ),
      },
    );
    expect(result.code).toBe(0);
    const listed = (result.messages[0]?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(listed).toEqual([
      'run_sql',
      'ask_question',
      'engine_info',
      'query_metric',
      'explain_metric',
      'describe_model',
      'explain_mark',
      'explain_lint_rule',
    ]);
    const payload = payloadOf(result.messages[1]);
    expect(payload.sql).toBe('select count(*) as n from orders');
    expect(payload.rows).toEqual([{ n: 3 }]);
    // Which schema answered is in the payload: the same statement against a caller's three tables and
    // against the catalog's two would look identical otherwise.
    expect(payload.schemaSource).toBe('server');
    expect(payload.schemaTables).toBe(2);
  });

  it('answers a repaired question only when the deployment opts into repair turns', async () => {
    // The shipped recipe budgets zero repair turns, so a first refusal is reported as the engine's
    // diagnosis. `--max-repairs 1` is the explicit override a deployment uses to let the server
    // re-ask once.
    const argv = ['mcp', '--db', ordersFile, '--llm', 'http://127.0.0.1:9/v1', '--model', 'scripted'];
    const ask = { question: 'How many orders are there?' };
    const refused = await run(argv, {
      env: { NL2CHARTS_API_KEY: 'k' },
      input: frames(call(1, 'ask_question', ask)),
      provider: () => scripted(['select nope from nope', 'select count(*) as n from orders']),
    });
    expect(refused.messages[0]?.error?.message).toContain('NL2C_E_ENGINE_FAILED');
    const repaired = await run([...argv, '--max-repairs', '1'], {
      env: { NL2CHARTS_API_KEY: 'k' },
      input: frames(call(1, 'ask_question', ask)),
      provider: () => scripted(['select nope from nope', 'select count(*) as n from orders']),
    });
    expect(repaired.messages[0]?.error).toBeUndefined();
    const payload = payloadOf(repaired.messages[0]);
    expect(payload.rows).toEqual([{ n: 3 }]);
    expect(payload.attempts).toBe(2);
  });

  it('leaves the tool out when the catalog is empty, and says so on stderr', async () => {
    const result = await run(
      ['mcp', '--db', ':memory:', '--llm', 'http://127.0.0.1:9/v1', '--model', 'scripted'],
      {
        env: { NL2CHARTS_API_KEY: 'k' },
        provider: () => scripted(['select 1']),
        input: frames({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      },
    );
    // A tool that was listed and would then refuse every question is a capability the server claimed
    // and does not have; the sentence on stderr is what tells a user which of the two inputs is missing.
    expect(result.err).toBe('catalog: this database has no tables; ask_question is not listed\n');
    const listed = (result.messages[0]?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(listed).not.toContain('ask_question');
  });

  it('refuses a model flag that cannot reach a model, before it opens the database', async () => {
    let opened = 0;
    const noModel = await run(['mcp', '--db', ordersFile, '--llm', 'http://127.0.0.1:9/v1'], {
      env: { NL2CHARTS_API_KEY: 'k' },
      openRunner: async () => { opened += 1; throw new Error('never'); },
    });
    expect(noModel.code).toBe(2);
    expect(noModel.err).toContain('--llm needs --model');
    const noKey = await run(['mcp', '--db', ordersFile, '--llm', 'http://127.0.0.1:9/v1', '--model', 'm'], {
      env: {},
      openRunner: async () => { opened += 1; throw new Error('never'); },
    });
    expect(noKey.code).toBe(2);
    expect(noKey.err).toContain('DEEPSEEK_API_KEY');
    expect(opened).toBe(0);
  });

  it('reports a refused statement as a tool error and keeps the session open', async () => {
    const result = await run(['mcp', '--db', ':memory:'], {
      input: frames(
        call(1, 'run_sql', { sql: 'insert into t values (1)' }),
        call(2, 'run_sql', { sql: 'select 1 as n' }),
      ),
    });
    // The guard refuses the write with a named code, and the second call is answered: a server that
    // dropped the session on a rejected statement would lose every conversation that tried one.
    expect(result.messages[0]?.error?.message).toContain('NL2C_E_GUARD_REJECTED');
    expect(payloadOf(result.messages[1]).rows).toEqual([{ n: 1 }]);
  });

  it('starts without ask_question when the catalog read fails and says why on stderr', async () => {
    let closed = 0;
    const runner: Runner = {
      sql: () => Promise.reject(new Error('catalog: permission denied')),
      // eslint-disable-next-line require-yield
      async *stream() { throw new Error('the host under test streams nothing'); },
      close: async () => { closed += 1; },
      capabilities: { engine: 'fake', dialect: 'sqlite', streaming: false, maxRows: 10 },
    };
    const result = await run(
      ['mcp', '--db', ':memory:', '--llm', 'http://127.0.0.1:9/v1', '--model', 'scripted'],
      {
        env: { NL2CHARTS_API_KEY: 'k' },
        provider: () => scripted(['select 1']),
        input: frames({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        openRunner: async () => runner,
      },
    );
    expect(result.code).toBe(0);
    expect(closed).toBe(1);
    expect(result.err).toBe('catalog: catalog: permission denied; ask_question is not listed\n');
    const listed = (result.messages[0]?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(listed).not.toContain('ask_question');
  });

  it('closes the store when the stream ends', async () => {
    let closed = 0;
    // A runner that answers nothing: this test is about the *close*, and a real engine would make the
    // count depend on the engine rather than on the host.
    const runner: Runner = {
      sql: () => Promise.reject(new Error('the host under test answers no statement')),
      // eslint-disable-next-line require-yield
      async *stream() { throw new Error('the host under test streams nothing'); },
      close: async () => { closed += 1; },
      capabilities: { engine: 'fake', dialect: 'sqlite', streaming: false, maxRows: 10 },
    };
    const result = await run(['mcp', '--db', ':memory:'], { input: frames({ jsonrpc: '2.0', id: 1, method: 'initialize' }), openRunner: async () => runner });
    expect(result.code).toBe(0);
    expect(closed).toBe(1);
  });

  it('runs only when the module is the one the runtime was asked to run', async () => {
    // The guard returns the work rather than branching at module scope, which is what makes both
    // answers to "was this the entry point" a call a test can make — the shape `eval/entry.ts` argues
    // for, and the reason this file has no uncovered branch. Importing this test did not start a
    // server, which is the first assertion; the second is that a match does.
    expect(runCli(undefined, import.meta.url, ['--help'])).toBeUndefined();
    expect(runCli('/somewhere/else.js', 'file:///tmp/actual.js', ['--help'])).toBeUndefined();
    let out = '';
    const started = runCli('/tmp/entry.js', 'file:///tmp/entry.js', ['--version'], {
      env: {},
      stdout: (chunk) => { out += chunk; },
    });
    expect(started).toBeInstanceOf(Promise);
    expect(await started).toBe(0);
    expect(out).toBe(`${VERSION}\n`);
  });

  it('runs when npm starts it through the bin symlink', async () => {
    // The 1.1.0 binary exited 0 with no output at all: npm installs a `bin` as a symlink under
    // `node_modules/.bin`, Node leaves `process.argv[1]` as the link path while `import.meta.url`
    // is the real path, and the guard compared the two as URLs. The guard follows symlinks now, so
    // the file the link points at is recognised as the entry point.
    const dir = mkdtempSync(join(tmpdir(), 'nl2charts-cli-entry-'));
    try {
      const real = fileURLToPath(import.meta.url);
      const link = join(dir, 'nl2charts');
      symlinkSync(real, link);
      let out = '';
      const started = runCli(link, pathToFileURL(real).href, ['--version'], {
        env: {},
        stdout: (chunk) => { out += chunk; },
      });
      expect(started).toBeInstanceOf(Promise);
      expect(await started).toBe(0);
      expect(out).toBe(`${VERSION}\n`);

      // A link to a different existing file is still not this module, even though both paths
      // resolve: the comparison has to reject, not just accept the symlinked spelling.
      const other = join(dir, 'other.js');
      writeFileSync(other, '// a second file\n');
      expect(runCli(link, pathToFileURL(other).href, ['--help'])).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the runner a target becomes', () => {
  it('opens DuckDB in memory writable, and answers a statement', async () => {
    const runner = await runnerFor({ kind: 'duckdb', value: ':memory:', readOnly: false }, undefined);
    try {
      const result = await runner.sql('select 2 + 3 as n');
      expect(result.rows).toEqual([{ n: 5 }]);
    } finally {
      await runner.close();
    }
  });

  it('reaches the engine factory each target names', async () => {
    const duck = await runnerFor({ kind: 'duckdb', value: ':memory:', readOnly: false }, undefined);
    // The native binding's own id, which is the string the engine reports and not the target's kind:
    // the two are deliberately different, so this asserts the factory that ran rather than the flag.
    expect(duck.capabilities.engine).toBe('duckdb-native');
    // No cap: the runner's own default, which is the branch a caller who omits the flag takes.
    expect(duck.capabilities.maxRows).toBe(10_000);
    await duck.close();

    const lite = await runnerFor({ kind: 'sqlite', value: ':memory:', readOnly: false }, undefined);
    expect(lite.capabilities.engine).toBe('sqlite');
    await lite.close();

    // PostgreSQL connects on first use, so this proves the branch without needing a server: the engine
    // the host built is the PostgreSQL one. `close` then releases a pool that never opened.
    const pg = await runnerFor({ kind: 'postgres', value: 'postgres://u:p@127.0.0.1:1/none', readOnly: true }, 10);
    expect(pg.capabilities.engine).toBe('postgres');
    await pg.close();
  });

  it('builds the MySQL engine from the URL, and reports a refused connection as one', async () => {
    // Two facts, and the second is the one worth having: the branch reaches the driver, and a database
    // that is not there fails as a *connection* rather than as an argument. The engine is created
    // lazily, so this test needs no server on either path.
    const mysql = await runnerFor({ kind: 'mysql', value: 'mysql://u:p@127.0.0.1:1/none', readOnly: true }, undefined);
    expect(mysql.capabilities.engine).toBe('mysql');
    try {
      await expect(mysql.sql('select 1')).rejects.toThrow();
    } finally {
      await mysql.close();
    }
  });

  it('caps rows at the flag, not at what a caller asks for', async () => {
    const runner = await runnerFor({ kind: 'duckdb', value: ':memory:', readOnly: false }, 2);
    try {
      expect(runner.capabilities.maxRows).toBe(2);
      const result = await runner.sql('select * from range(10) as t(i)');
      expect(result.rows).toHaveLength(2);
      expect(result.truncated).toBe(true);
    } finally {
      await runner.close();
    }
  });
});
