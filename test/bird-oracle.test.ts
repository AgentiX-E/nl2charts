import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { createOracle } from '../eval/bird/oracle.js';

// A real Python process, a real SQLite file, no mocks: the protocol is the
// contract, and the only way to know it holds is to speak it.
const root = mkdtempSync(join(tmpdir(), 'nl2charts-oracle-'));
mkdirSync(join(root, 'shop'), { recursive: true });
const writer = new DatabaseSync(join(root, 'shop', 'shop.sqlite'));
writer.exec(`
  create table items (id integer, name text, price real, blob_col blob);
  insert into items values (1, 'pen', 1.5, x'0a0b');
  insert into items values (2, 'cup', 3.25, null);
  insert into items values (3, 'pen', 1.5, null);
`);
writer.close();

const oracle = createOracle(resolve('eval/bird/oracle.py'), root);
afterAll(async () => {
  await oracle.close();
  rmSync(root, { recursive: true, force: true });
});

describe('SQLite execution oracle', () => {
  it('returns ordered tuples, not named rows', async () => {
    const result = await oracle.run('shop', 'select price, name from items order by id');
    expect(result.ok).toBe(true);
    expect(result.columns).toEqual(['price', 'name']);
    expect(result.rows).toEqual([
      [1.5, 'pen'],
      [3.25, 'cup'],
      [1.5, 'pen'],
    ]);
  });

  it('preserves duplicate rows and duplicate column names', async () => {
    const rows = await oracle.run('shop', 'select 1 as a, 2 as a');
    expect(rows.rows).toEqual([[1, 2]]);
    const duplicates = await oracle.run('shop', 'select name from items where name = \'pen\'');
    expect(duplicates.rows).toHaveLength(2);
  });

  it('encodes a blob so the row survives JSON', async () => {
    const [row] = (await oracle.run('shop', 'select blob_col from items where id = 1')).rows;
    expect(row?.[0]).toEqual({ $b64: 'Cgs=' });
  });

  it('reports a SQL error as data instead of crashing the process', async () => {
    const result = await oracle.run('shop', 'select missing from items');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('no such column');
  });

  it('carries the name SQLite gave the failure, so a repair can act on the class', async () => {
    // `oracle.py` returns `errorName`, `run.ts` turns it into the hint a repair turn is
    // asked with, and the decoder here used to drop it — so every repair was told the code
    // was `undefined` and the branch that adds the code was unreachable in production.
    const result = await oracle.run('shop', 'select missing from items');
    expect(result.errorName).toBe('SQLITE_ERROR');
    expect(result.errorCode).toBeGreaterThan(0);
  });

  it('leaves the code absent when the failure was not SQLite that raised it', async () => {
    // A missing database fails in this client, not in SQLite: there is no name to report,
    // and a synthesised one would make a harness bug look like a query error.
    const result = await oracle.run('absent', 'select 1');
    expect(result.errorName).toBeUndefined();
    expect(result.errorCode).toBeUndefined();
  });

  it('reports a missing database as an error, not a hang', async () => {
    const result = await oracle.run('absent', 'select 1');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('database not found');
  });

  it('keeps a database usable after a failed statement', async () => {
    expect((await oracle.run('shop', 'select from')).ok).toBe(false);
    expect((await oracle.run('shop', 'select count(*) from items')).rows).toEqual([[3]]);
  });

  it('aborts a runaway statement on the step budget, deterministically, and keeps running after', () => {
    // The guard is a number of VM instructions, not a wall clock: an identical re-run of
    // the rewrite pricer on a busy machine reported one broken rewrite against zero on the
    // same statements, which is a reading about the load rather than about the statement.
    // The budget is lowered through the environment so the test does not execute 400M steps.
    const requests = [
      JSON.stringify({ id: 'ok', db: 'shop', sql: 'select count(*) from items' }),
      JSON.stringify({
        id: 'heavy',
        db: 'shop',
        sql: 'with recursive c(x) as (select 1 union all select x + 1 from c where x < 100000000) select count(*) from c',
      }),
      JSON.stringify({ id: 'after', db: 'shop', sql: 'select 1' }),
    ].join('\n');
    const child = spawnSync('python3', [resolve('eval/bird/oracle.py'), root], {
      input: `${requests}\n`,
      env: { ...process.env, NL2C_ORACLE_STEP_BUDGET: '1000000' },
      encoding: 'utf8',
    });
    expect(child.status).toBe(0);
    const responses = child.stdout
      .trim()
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { id: string; ok: boolean; rows?: unknown[][]; error?: string });
    expect(responses.map((response) => response.id)).toEqual(['ok', 'heavy', 'after']);
    expect(responses[0]?.ok).toBe(true);
    expect(responses[0]?.rows).toEqual([[3]]);
    expect(responses[1]?.ok).toBe(false);
    expect(responses[1]?.error).toContain('interrupted');
    expect(responses[2]?.ok).toBe(true);
  });

  it('runs concurrent requests and matches each response to its request', async () => {
    const results = await Promise.all([
      oracle.run('shop', 'select 1'),
      oracle.run('shop', 'select 2'),
      oracle.run('shop', 'select 3'),
      oracle.run('shop', 'select 4'),
    ]);
    expect(results.map((result) => result.rows[0]?.[0])).toEqual([1, 2, 3, 4]);
  });
});

/**
 * A second Python process that speaks the same protocol badly.
 *
 * `oracle.py` is one implementation of the wire format, not the format itself, and the
 * client's job on this side is to survive a peer that is noisier than the one we ship: a
 * banner line, a response for a request nobody made, a response with no timing. Each of
 * those is a branch in the decoder, and none of them can be reached through the script in
 * `eval/` because it never does any of it. So the fixture is a real peer, not a stub.
 */
const awkward = `
import json, sys

# A pipe is block-buffered: without the flush the client waits for an answer that the
# interpreter is holding in a buffer, which looks exactly like a hang.
print("", flush=True)
print(json.dumps({"id": "not-a-request", "ok": True, "rows": []}), flush=True)
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    request = json.loads(line)
    print(json.dumps({"id": request["id"], "ok": True, "rows": [[request["sql"]]]}), flush=True)
`;

describe('the protocol client against a noisy peer', () => {
  it('ignores a banner line, a response for no request, and a missing timing', async () => {
    const script = join(root, 'awkward_oracle.py');
    writeFileSync(script, awkward);
    const peer = createOracle(script, root);
    try {
      const result = await peer.run('shop', 'select 1');
      expect(result.rows).toEqual([['select 1']]);
      // The peer sent neither `ms` nor `columns`: the decoder fills both, so a caller never
      // has to check for them before doing arithmetic on a duration.
      expect(result.ms).toBe(0);
      expect(result.columns).toEqual([]);
      // A peer that sends no `us` is reporting whole milliseconds, which is a coarser instrument
      // than the metric needs. The decoder keeps the value it can read and says where it came
      // from, so the timer can refuse to compute a ratio from it instead of publishing τ = 1.
      expect(result.us).toBe(0);
      expect(result.usFromMilliseconds).toBe(true);
    } finally {
      await peer.close();
    }
  });

  it('reports microseconds, because a millisecond clock cannot compute a ratio', async () => {
    // Most BIRD statements finish inside a millisecond, so `ms` reads 0 on both sides of an
    // efficiency comparison and the ratio is 0/0. `us` is the same stopwatch at microsecond
    // resolution; R-VES is computed from it, and `ms` stays whole because a timeout budget is
    // written in whole milliseconds.
    const result = await oracle.run('shop', 'select count(*) from items');
    const us = result.us ?? Number.NaN;
    expect(us).toBeGreaterThan(0);
    expect(us).toBeGreaterThanOrEqual(result.ms * 1000);
    // `ms` stays whole: a timeout budget is written in milliseconds, and a fractional one would
    // make the deadline arithmetic depend on the clock's resolution.
    expect(Number.isInteger(result.ms)).toBe(true);
    // `us` carries one decimal place, not more and not fewer. The first version of this test
    // asserted `us % 1 !== 0`, which reads as "the tenths digit is not zero" — true nine times in
    // ten and false the tenth, i.e. a ten-percent flaky test that asserted the clock's own
    // aliasing rather than the protocol's resolution. This is the same claim without the guess.
    expect(Math.abs(us * 10 - Math.round(us * 10))).toBeLessThan(1e-6);
  });

  it('rejects a request made after close instead of writing to a dead pipe', async () => {
    const peer = createOracle(resolve('eval/bird/oracle.py'), root);
    await peer.close();
    await expect(peer.run('shop', 'select 1')).rejects.toThrow(/oracle is closed/);
  });

  it('closes twice without waiting for an exit that already happened', async () => {
    const peer = createOracle(resolve('eval/bird/oracle.py'), root);
    await peer.close();
    await expect(peer.close()).resolves.toBeUndefined();
  });

  it('answers a request that was in flight when the input closed, instead of hanging', async () => {
    const peer = createOracle(resolve('eval/bird/oracle.py'), root);
    // `close()` ends stdin, which the process sees only after it has answered everything it
    // already read. A client that resolved `close()` by racing the answers would leave this
    // promise pending forever, and a benchmark that hangs is indistinguishable from one
    // that is slow.
    const inFlight = peer.run('shop', 'select count(*) from items');
    await peer.close();
    await expect(inFlight).resolves.toMatchObject({ ok: true, rows: [[3]] });
  });
});
