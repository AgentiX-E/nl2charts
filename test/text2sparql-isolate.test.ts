/**
 * The isolated reader: a graph in a worker, and a budget on every statement.
 *
 * Two things this file has to prove, because they are why it exists. First, a statement can be
 * stopped — the budget is real, and the engine reads again afterwards, which a run that stops a
 * dozen statements depends on. Second, the thread that can be killed and the in-process engine
 * agree on what an answer looks like: same columns, same rows, same order. The differential test
 * below is what keeps the worker's shaping honest if either side is edited.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSparqlEngine } from '@agentix-e/nl2charts-node/graph';
import { isStatementStopped, openIsolatedKg, Session, settleWaiting, StatementStopped } from '../eval/text2sparql/isolate.js';
import type { Waiting } from '../eval/text2sparql/isolate.js';
import type { KgFile } from '../eval/text2sparql/kg.js';
import { CHEAP_COUNT, CORRELATED_NOT_EXISTS, denseGraph } from './helpers/sparql-pathological.js';

const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" ;
    <http://valuenet/ontop/singer#age> "41"^^<http://www.w3.org/2001/XMLSchema#integer> .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" .
`;

const PREFIX = 'PREFIX : <http://valuenet/ontop/>\n';

function graphOnDisk(text: string): KgFile {
  const dir = mkdtempSync(join(tmpdir(), 'sparql-isolate-'));
  const path = join(dir, 'spider_fixture.ttl');
  writeFileSync(path, text);
  return { name: 'fixture', path, format: 'ttl' };
}

describe('openIsolatedKg', () => {
  it('answers a statement in a worker, with the columns the engine would project', async () => {
    const engine = await openIsolatedKg(graphOnDisk(TTL));
    try {
      const result = await engine.run(
        `${PREFIX}SELECT ?name ?age WHERE { ?s a :singer ; :singer\\#name ?name . OPTIONAL { ?s :singer\\#age ?age } } ORDER BY ?name`,
      );
      expect(result.columns).toEqual(['name', 'age']);
      expect(result.rows).toEqual([
        { name: 'Alice', age: '41' },
        { name: 'Bob', age: null },
      ]);
    } finally {
      await engine.close();
    }
  });

  it('agrees with the in-process engine, column for column and row for row', async () => {
    const file = graphOnDisk(TTL);
    const isolated = await openIsolatedKg(file);
    const inline = await createSparqlEngine({ data: [TTL], format: 'ttl' });
    const statements = [
      `${PREFIX}SELECT ?s WHERE { ?s a :singer }`,
      `${PREFIX}SELECT * WHERE { ?s :singer\\#name ?name }`,
      `${PREFIX}SELECT ?name ?age WHERE { ?s a :singer ; :singer\\#name ?name . OPTIONAL { ?s :singer\\#age ?age } }`,
      `${PREFIX}SELECT (COUNT(*) AS ?n) WHERE { ?s a :singer }`,
      `${PREFIX}SELECT ?missing ?name WHERE { ?s :singer\\#name ?name }`,
      `${PREFIX}ASK WHERE { ?s :singer\\#name "Alice" }`,
      `${PREFIX}CONSTRUCT { ?s :singer\\#name ?name } WHERE { ?s :singer\\#name ?name }`,
    ];
    try {
      for (const statement of statements) {
        const mine = await isolated.run(statement);
        const theirs = await inline.run(statement);
        // Every shape is compared, because the two engines have to be the same instrument: the
        // columns of a table, the rows of it, and the triples of a graph.
        expect(mine.columns, statement).toEqual(theirs.columns);
        expect(mine.rows, statement).toEqual(theirs.rows);
        expect(mine.triples?.length, statement).toBe(theirs.triples?.length);
      }
    } finally {
      await isolated.close();
      await inline.close();
    }
  });

  it('reports a statement the store refuses as an engine failure, with the store\'s sentence', async () => {
    const engine = await openIsolatedKg(graphOnDisk(TTL));
    try {
      await expect(engine.run(`${PREFIX}SELECT WHERE {`)).rejects.toThrow(/SPARQL execution failed: /);
    } finally {
      await engine.close();
    }
  });

  it('stops a statement that overruns its budget, and says what the budget was', async () => {
    const engine = await openIsolatedKg(graphOnDisk(TTL), { statementMs: 0 });
    const statement = `${PREFIX}SELECT ?s WHERE { ?s a :singer }`;
    try {
      const stopped = await engine.run(statement).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(isStatementStopped(stopped)).toBe(true);
      expect((stopped as StatementStopped).budgetMs).toBe(0);
      expect((stopped as Error).message).toBe('the statement ran longer than 0ms and was stopped');
      // The worker was stopped with the statement, so this one has to reopen the graph. It is
      // stopped too — the budget is still zero — and that is the point: the failure is a budget,
      // not a dead engine.
      await expect(engine.run(statement)).rejects.toBeInstanceOf(StatementStopped);
    } finally {
      await engine.close();
    }
  });

  it('stops the corpus\'s own correlated NOT EXISTS, and reads the next statement anyway', async () => {
    const engine = await openIsolatedKg(graphOnDisk(denseGraph(20)), { statementMs: 200 });
    try {
      await expect(engine.run(CORRELATED_NOT_EXISTS)).rejects.toBeInstanceOf(StatementStopped);
      // The graph was reopened by the stop, and a statement that fits in the budget still runs:
      // one unreadable question must not take the other nineteen of its graph with it.
      const count = await engine.run(CHEAP_COUNT);
      expect(count.rows).toEqual([{ n: '20' }]);
    } finally {
      await engine.close();
    }
  });

  it('names the file and how many characters it read when the graph will not load', async () => {
    const file = graphOnDisk('<http://x> <http://y> "unterminated .');
    await expect(openIsolatedKg(file)).rejects.toThrow(/spider_fixture\.ttl \(ttl, \d+ chars\) did not load: /);
  });

  it('says so when the file itself cannot be read', async () => {
    const missing: KgFile = { name: 'gone', path: join(tmpdir(), 'no-such-graph-4c1f.ttl'), format: 'ttl' };
    await expect(openIsolatedKg(missing)).rejects.toThrow(/did not load: /);
  });

  it('fails a statement that is in flight when the worker is ended, rather than waiting forever', async () => {
    // The statement has to still be running when the worker is ended, and the three-triple fixture
    // does not guarantee that: on a fast machine it returned its two rows before `close` landed, so
    // the test asserted a timing rather than a contract — it went red on CI and green locally on the
    // same commit. The shape below is the corpus's own pathological query at a measured 4.7 s, so
    // "in flight" is a fact about the statement instead of a hope about the scheduler.
    const engine = await openIsolatedKg(graphOnDisk(denseGraph(20)));
    // Not awaited: the statement is in flight when `close` ends the worker, which is the way a
    // dead worker is met in practice — a WASM trap, an out-of-memory, a kill. The host has to hear
    // about it, because the alternative is a run that waits for a reply nobody will send.
    const running = engine.run(CORRELATED_NOT_EXISTS);
    await engine.close();
    await expect(running).rejects.toThrow(/exited with code|engine is closed|not running/);
  });

  it('is closed twice without complaint, and stays closed', async () => {
    const engine = await openIsolatedKg(graphOnDisk(TTL));
    await engine.close();
    await engine.close();
    // A worker stopped by a budget is reopened on the next statement; an engine the caller closed
    // is closed. Without that difference a `finally { close() }` in a loop could resurrect it.
    await expect(engine.run(`${PREFIX}SELECT ?s WHERE { ?s a :singer }`)).rejects.toThrow(/engine is closed/);
  });

  it('does not read an engine failure as a budget stop', () => {
    expect(isStatementStopped(new Error('SPARQL execution failed: nope'))).toBe(false);
    expect(isStatementStopped('not an error at all')).toBe(false);
  });
});

/**
 * The two facts a reply meets when it is late, and the one thing a stopped session must do.
 *
 * The engine replaces a stopped session before asking it anything, so nothing on the ordinary path
 * asks a dead worker a question. That is why these are tested here rather than through the engine:
 * the guard is a contract of the session, and a contract exercised only by luck is not tested.
 */
describe('a session whose question is no longer being asked', () => {
  it('resolves the waiter the reply names and cancels its budget', async () => {
    const waiting = new Map<number, Waiting>();
    const resolved: string[] = [];
    let fired = false;
    const timer = setTimeout(() => {
      fired = true;
    }, 0);
    waiting.set(7, {
      resolve: (reply) => {
        resolved.push(reply.t);
      },
      reject: () => {
        throw new Error('a waiter that was resolved must not be rejected');
      },
      timer,
    });
    expect(settleWaiting(waiting, { t: 'ask', id: 7, value: true })).toBe(true);
    expect(resolved).toEqual(['ask']);
    expect(waiting.has(7)).toBe(false);
    // The budget is cancelled, not merely ignored: a timer left running would stop a session for a
    // statement that has already answered.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fired).toBe(false);
  });

  it('drops a reply nobody is waiting for, rather than throwing into the event loop', () => {
    // A statement that overran its budget is stopped; the worker may have posted its rows before the
    // stop landed. Those rows reach a host with no waiter, and resolving nothing is the whole answer.
    expect(settleWaiting(new Map<number, Waiting>(), { t: 'rows', id: 7, rows: [] })).toBe(false);
  });

  it('refuses a question asked of a session that was stopped', async () => {
    const session = new Session();
    session.stop();
    await expect(session.ask({ t: 'open' })).rejects.toThrow(/not running/u);
  });
});
