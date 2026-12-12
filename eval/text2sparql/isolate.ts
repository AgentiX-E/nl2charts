/**
 * A graph read in a thread that can be stopped, with a budget per statement.
 *
 * ## The fact that made this file necessary
 *
 * The published Spider4SPARQL corpus contains questions whose gold query a SPARQL engine cannot
 * answer in any reasonable time: `world_1` pair 764 asks for the average life expectancy of the
 * countries where English is not official, and its gold is a `NOT EXISTS` whose correlation to the
 * outer solution is a `FILTER (?t1_name in (?t22_name))` inside the subquery. Oxigraph cannot push
 * that correlation into the subquery, so it re-evaluates a 235,000-row join once per country. On a
 * 38,148-triple graph the statement ran for more than fifteen minutes without returning, and there
 * are several such questions in `world_1` alone.
 *
 * That is a fact about the corpus, not a defect of this harness, and it has one consequence: a
 * board read cannot be an unbounded `for` loop. A statement that will not return in a budget is
 * stopped, named, and counted as unread — the reading then says "one thousand and thirty-two
 * answers, two questions too expensive to run" instead of never saying anything at all.
 *
 * ## Why a worker thread, and why it is killable
 *
 * `store.query` is synchronous WASM: it blocks its thread, so a timer in the same thread cannot
 * fire. Stopping it means running it somewhere disposable. The worker owns one store, the host
 * owns the clock, and a statement that overruns ends the worker; the next statement starts a fresh
 * one and reloads the graph — 150 ms, measured, against a budget that is seconds.
 *
 * ## One budget, one enforcement
 *
 * A statement is stopped by the timer and by nothing else. The zero case is refused before the
 * message is sent rather than raced for, because a budget of zero is an instruction — no statement
 * may run — and a test that had to wait out a timer to read a result would be a slow test of the
 * wrong thing.
 *
 * ## What "stopped" is not
 *
 * It is not a wrong answer. A model's query that fails to parse is the model's mistake and belongs
 * in `wrong`; a query this harness refused to finish is this harness's budget and belongs in
 * `unread`. The two are told apart by `StatementStopped` travelling out of `run`.
 */
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { graphStatementHead, isTruncation, sparqlProjection, truncatedTails } from '@agentix-e/nl2charts-node/graph';
import type { GraphEngine, GraphRunResult } from '@agentix-e/nl2charts-node/graph';
import type { KgFile } from './kg.js';

/** The repository root, from this file's own location: `eval/text2sparql/` is two levels down. */
const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** The worker entry, resolved as a URL so it is found from any working directory. */
const WORKER = new URL('./worker.mjs', import.meta.url);

/** The oxigraph the store is built from, resolved from the package that declares the dependency. */
const ENGINE_PACKAGE = join(ROOT, 'packages/node/package.json');

/** The parser each serialisation asks for. The worker receives this string, not a guess. */
const MEDIA_TYPE = new Map<'ttl' | 'nt' | 'nq', string>([
  ['ttl', 'text/turtle'],
  ['nt', 'application/n-triples'],
  ['nq', 'application/n-quads'],
]);

/**
 * How long a statement may run before it is stopped.
 *
 * Thirty seconds is not a claim about what a query *should* cost. It is four orders of magnitude
 * above what the corpus's ordinary questions cost on these graphs (the median is single-digit
 * milliseconds) and two below the cost of the quadratic ones, so it separates the two populations
 * without ever being the reason a good question went unread.
 */
export const DEFAULT_STATEMENT_MS = 30_000;

/** A statement that was stopped for taking longer than its budget. */
export class StatementStopped extends Error {
  constructor(readonly budgetMs: number) {
    super(`the statement ran longer than ${String(budgetMs)}ms and was stopped`);
    this.name = 'StatementStopped';
  }
}

/** Whether a thrown value is this budget, as opposed to an engine failure. */
export function isStatementStopped(error: unknown): error is StatementStopped {
  return error instanceof StatementStopped;
}

export interface IsolatedOptions {
  /** Milliseconds one statement may run for. A budget of zero stops every statement. */
  readonly statementMs?: number;
  /**
   * Where a repaired load says so.
   *
   * A graph cut at its last ended statement is a graph with fewer triples than its author wrote, and
   * the reading it produces has to carry that fact or the board silently mixes "answered" with
   * "answered on what was left of the file". The line names the file, how many characters were
   * dropped, and that it was the parser's end-of-file that decided — the three things a reader needs
   * to judge how much of the graph the score was computed against.
   */
  readonly log?: (line: string) => void;
}

/** One message the worker answers, always carrying the id the host gave it. */
type Reply =
  | { readonly t: 'opened'; readonly id: number }
  | { readonly t: 'failed'; readonly id: number; readonly why: string; readonly chars: number }
  | { readonly t: 'rows'; readonly id: number; readonly rows: readonly (readonly (readonly [string, string])[])[] }
  | { readonly t: 'ask'; readonly id: number; readonly value: boolean }
  | { readonly t: 'triples'; readonly id: number; readonly triples: readonly (readonly [string, string, string])[] }
  | { readonly t: 'error'; readonly id: number; readonly why: string };

/** The replies an `open` message can get, and the ones a `run` message can get. */
type OpenReply = Extract<Reply, { t: 'opened' | 'failed' }>;
type RunReply = Extract<Reply, { t: 'rows' | 'ask' | 'triples' | 'error' }>;

export interface Waiting {
  readonly resolve: (reply: Reply) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: NodeJS.Timeout;
}

/**
 * Resolve the question a reply names, if that question is still being asked. Returns whether it was.
 *
 * Almost every reply names a question that is waiting for it. The exception is the reason this is a
 * function rather than three lines inside the worker's `message` handler: a statement that overran
 * its budget is stopped, and the worker may have posted its rows before the stop landed, so the rows
 * arrive at a host with nothing waiting for them. Resolving a waiter that is not there would throw
 * inside an event callback, which in Node takes the process down — a late answer to a question
 * nobody asks any more is the one thing a harness must survive silently.
 *
 * Exported so the guard can be tested as itself. A branch reachable only through a race between a
 * timer and a worker's message is a branch no test can ask for, and an unmeasured guard is a claim
 * of coverage rather than coverage.
 */
export function settleWaiting(waiting: Map<number, Waiting>, reply: Reply): boolean {
  const entry = waiting.get(reply.id);
  if (entry === undefined) return false;
  waiting.delete(reply.id);
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  entry.resolve(reply);
  return true;
}

/**
 * A value that arrives later, or fails to.
 *
 * The executor runs synchronously, so both slots are assigned before anything can call them; the
 * definite-assignment marker says that and keeps two functions that can never run out of the file.
 */
function deferred(): { promise: Promise<Reply>; resolve: (reply: Reply) => void; reject: (error: Error) => void } {
  let resolve!: (reply: Reply) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Reply>((keep, fail) => {
    resolve = keep;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/**
 * One worker and the statements waiting on it.
 *
 * A worker that overruns is terminated rather than left running: a synchronous WASM loop keeps a
 * core busy forever otherwise, and a run that stops twenty statements would end with twenty cores
 * pegged and a process that will not exit.
 *
 * Exported so the one contract a stopped session has — a question asked of it fails at once instead
 * of waiting for a worker that is gone — is tested as that contract. The engine above it happens to
 * replace a stopped session before asking, which is exactly why nothing else exercises the guard.
 */
export class Session {
  readonly #worker: Worker;
  readonly #waiting = new Map<number, Waiting>();
  #dead = false;
  #nextId = 1;

  constructor() {
    this.#worker = new Worker(WORKER);
    this.#worker.on('message', (reply: Reply) => this.#settle(reply));
    // A worker can die on its own: a WASM trap on a graph the parser accepted, an out-of-memory, a
    // bug in the store. Without these two listeners the host would wait for a reply that is never
    // coming, which is the failure this class exists to prevent.
    this.#worker.on('error', (error: Error) => this.#fail(error.message));
    this.#worker.on('exit', (code) => this.#fail(`the graph worker exited with code ${String(code)}`));
  }

  get dead(): boolean {
    return this.#dead;
  }

  #settle(reply: Reply): void {
    settleWaiting(this.#waiting, reply);
  }

  #fail(why: string): void {
    this.#dead = true;
    for (const [id, waiting] of this.#waiting) {
      this.#waiting.delete(id);
      if (waiting.timer !== undefined) clearTimeout(waiting.timer);
      waiting.reject(new Error(why));
    }
  }

  /**
   * Send a message and wait for its reply, for at most `budgetMs` after it was sent.
   *
   * The reply type is the caller's to name: a `run` message is answered by one of four shapes and
   * an `open` message by one of two, and the split is what lets each caller narrow without a
   * defensive branch for a message the worker never sends.
   */
  async ask<T extends Reply = Reply>(message: Record<string, unknown>, budgetMs?: number): Promise<T> {
    if (this.#dead) throw new Error('the graph worker is not running');
    // A budget of zero is a real instruction: no statement is allowed to run at all. It is how the
    // budget is tested without waiting thirty seconds for a statement that overruns it.
    if (budgetMs !== undefined && budgetMs <= 0) {
      this.stop();
      throw new StatementStopped(budgetMs);
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const pending = deferred();
    const waiting: Waiting = {
      resolve: pending.resolve,
      reject: pending.reject,
      ...(budgetMs === undefined
        ? {}
        : {
            timer: setTimeout(() => {
              this.#waiting.delete(id);
              this.stop();
              pending.reject(new StatementStopped(budgetMs));
            }, budgetMs),
          }),
    };
    this.#waiting.set(id, waiting);
    this.#worker.postMessage({ ...message, id });
    return (await pending.promise) as T;
  }

  /** End the worker. Idempotent, because a caller that closes twice is a real caller. */
  stop(): void {
    if (this.#dead) return;
    this.#dead = true;
    void this.#worker.terminate();
  }
}

/**
 * The Oxigraph module URL the worker should import.
 *
 * The worker has no bare specifiers of its own — a worker thread does not inherit a TypeScript
 * loader and would fail to resolve a workspace dependency — so the host resolves the engine from
 * the package that depends on it and hands the URL over.
 */
function oxigraphUrl(): string {
  const require = createRequire(ENGINE_PACKAGE);
  return pathToFileURL(require.resolve('oxigraph/node.js')).href;
}

/** A binding table shaped exactly as the in-process engine shapes one. */
function tableOf(
  query: string,
  rows: readonly (readonly (readonly [string, string])[])[],
): { columns: string[]; rows: Record<string, string | null>[] } {
  const columns = [...(sparqlProjection(query) ?? [])];
  const known = new Set(columns);
  const shaped: Record<string, string | null>[] = [];
  for (const cells of rows) {
    const row: Record<string, string | null> = {};
    for (const [variable, value] of cells) {
      row[variable] = value;
      if (!known.has(variable)) {
        known.add(variable);
        columns.push(variable);
      }
    }
    shaped.push(row);
  }
  for (const row of shaped) {
    for (const column of columns) {
      if (!(column in row)) row[column] = null;
    }
  }
  return { columns, rows: shaped };
}

/**
 * Open one graph in a worker, with a budget per statement.
 *
 * A graph that will not parse fails here with the parser's own sentence, shaped by the caller: the
 * worker reports what the store said and how many characters it was given, because `x.ttl
 * (ttl, 2228224 chars) did not load: Unexpected end of file` is the only sentence a reader of the
 * archive can act on.
 */
export async function openIsolatedKg(file: KgFile, options: IsolatedOptions = {}): Promise<GraphEngine> {
  const budgetMs = options.statementMs ?? DEFAULT_STATEMENT_MS;
  // Every serialisation the walk accepts has a media type; the map is the closed list of them.
  const mediaType = MEDIA_TYPE.get(file.format)!;
  /**
   * Load the graph into a session, or say what the parser said.
   *
   * The same call opens the first worker and every replacement, with the verb naming which one a
   * reader is looking at: `did not load` is a fact about the archive, `did not reopen` is a fact
   * about this run, and a message that said the first for both would send somebody to re-download
   * a file that was fine.
   */
  const openInto = async (target: Session, verb: 'load' | 'reopen'): Promise<Session> => {
    const reply = await target.ask<OpenReply>({
      t: 'open',
      path: file.path,
      format: file.format,
      mediaType,
      oxigraph: oxigraphUrl(),
    });
    if (reply.t === 'opened') return target;
    const refusal = `${file.path} (${file.format}, ${String(reply.chars)} chars) did not ${verb}: ${reply.why}`;
    target.stop();
    if (!isTruncation(reply.why)) throw new Error(refusal);
    /**
     * The document ended inside its last statement, so the statement is not a statement.
     *
     * The archive this board is read on holds one such graph — `wta_1`, cut mid-IRI at 2,228,224
     * characters — and refusing it whole cost 62 of 1,034 questions without saying so: an unscored
     * question is not a wrong one and does not appear in any tally. The repair keeps every statement
     * that ended and drops only the one that did not, which is the whole of what the file still is.
     */
    // The text layer cannot say which prefix is a document — a `.` ends a statement and also occurs
    // inside an IRI, and this archive's cut is in the second sense — so the parser is asked about
    // each candidate in turn, longest first. The first prefix that loads is the document the file
    // still is.
    const tails = truncatedTails(readFileSync(file.path, 'utf8'));
    for (const tail of tails) {
      const retry = new Session();
      const again = await retry.ask<OpenReply>({
        t: 'open',
        path: file.path,
        text: tail.text,
        format: file.format,
        mediaType,
        oxigraph: oxigraphUrl(),
      });
      if (again.t === 'failed') {
        retry.stop();
        continue;
      }
      options.log?.(
        `repaired: ${file.path} ended inside a statement; kept every statement before it and dropped `
        + `${String(tail.dropped)} characters`,
      );
      return retry;
    }
    // The first refusal is the one reported: it is about the file the caller has, and the others are
    // about documents that existed only inside this function.
    throw new Error(refusal);
  };
  /** Closing is final. A worker stopped by a budget is reopened; an engine the caller closed is not. */
  let closed = false;
  // `openInto` may hand back a different worker: a cut document is retried on a fresh session,
  // because the one that refused it has been stopped and a stopped worker cannot be reused.
  let session = await openInto(new Session(), 'load');

  /**
   * The next statement needs a store, and a worker that was stopped is replaced here.
   *
   * Reloading costs 150 ms on the graph that made this module necessary, against a budget of
   * seconds, so the replacement is made when it is needed rather than eagerly at every stop.
   */
  const live = async (): Promise<Session> => {
    session = await openInto(new Session(), 'reopen');
    return session;
  };

  return {
    id: 'sparql-oxigraph-isolated',
    dialect: 'sparql',
    streaming: false,
    async run(query: string): Promise<GraphRunResult> {
      if (closed) throw new Error('the graph engine is closed');
      const active = session.dead ? await live() : session;
      const head = graphStatementHead(query, 'sparql');
      const reply = await active.ask<RunReply>({ t: 'run', query, head }, budgetMs);
      switch (reply.t) {
        case 'rows':
          return tableOf(query, reply.rows);
        case 'ask':
          return { columns: ['ask'], rows: [{ ask: reply.value }] };
        case 'triples':
          return { columns: [], rows: [], triples: reply.triples };
        case 'error':
          throw new Error(`SPARQL execution failed: ${reply.why}`);
      }
    },
    async close(): Promise<void> {
      closed = true;
      session.stop();
    },
  };
}
