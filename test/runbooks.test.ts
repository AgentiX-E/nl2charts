import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { createSqliteEngine, createPostgresEngine, createMysqlEngine, describeConnector } from '@agentix-e/nl2charts-node';
import { createMcpServer } from '@agentix-e/nl2charts-mcp';
import { sealTrace, verifyTrace, replayTrace } from '@agentix-e/nl2charts-studio';

/**
 * Runbook drills.
 *
 * Each runbook in `docs/runbooks/` tells an operator what a failure looks like and
 * what to do about it. Prose that was never executed is a guess, so every drill
 * here reproduces the failure and asserts the signal the runbook promises: the
 * error code, the absence of a credential, and the fact that the system is still
 * usable afterwards.
 */

const ROOT = join(__dirname, '..');
const POSTGRES = process.env.PG_TEST_URL;
const MYSQL = process.env.MYSQL_TEST_URL;

const MODEL: SemanticModel = {
  name: 'shop',
  tables: [{ name: 'orders', columns: [{ name: 'order_id', type: 'string' }, { name: 'amount', type: 'number' }] }],
  relationships: [],
  dimensions: [],
  metrics: [
    {
      name: 'revenue',
      kind: 'simple',
      table: 'orders',
      aggregation: 'sum',
      column: 'amount',
      grain: ['order_id'],
      additivity: 'additive',
    },
  ],
};

describe('runbook: connection failure', () => {
  it('names the engine and hides the password, for every connector', async () => {
    for (const kind of ['postgres', 'mysql'] as const) {
      const describe = describeConnector(kind, `${kind}://analyst:s3cret@127.0.0.1:1/none`);
      expect(describe, kind).toContain('analyst:***@');
      expect(describe, kind).not.toContain('s3cret');
    }
  });

  it.skipIf(POSTGRES === undefined)('survives a refused PostgreSQL connection and reports it as an engine failure', async () => {
    const engine = await createPostgresEngine({ connectionString: 'postgres://analyst:s3cret@127.0.0.1:1/none' });
    const failure = await engine
      .run('select 1')
      .then(() => undefined)
      .catch((cause: unknown) => cause as Error & { code?: string });
    expect(failure?.code).toBe('NL2C_E_ENGINE_FAILED');
    expect(failure?.message).toMatch(/analyst:\*\*\*@/);
    expect(failure?.message).not.toContain('s3cret');
    await engine.close();
  });

  it.skipIf(MYSQL === undefined)('survives a refused MySQL connection the same way', async () => {
    const engine = await createMysqlEngine({ connectionString: 'mysql://analyst:s3cret@127.0.0.1:1/none' });
    const failure = await engine
      .run('select 1')
      .then(() => undefined)
      .catch((cause: unknown) => cause as Error & { code?: string });
    expect(failure?.code).toBe('NL2C_E_ENGINE_FAILED');
    expect(failure?.message).not.toContain('s3cret');
    await engine.close();
  });
});

describe('runbook: read-only rejection', () => {
  it('refuses a write before it leaves the process, and the data is unchanged', async () => {
    const engine = await createSqliteEngine({ path: ':memory:', readOnly: false });
    await engine.run('create table t (a integer)');
    await engine.run('insert into t values (1)');
    const runner = createRunner({ engine });
    await expect(runner.sql('delete from t')).rejects.toMatchObject({ code: 'NL2C_E_GUARD_REJECTED' });
    const after = await runner.sql('select count(*) as n from t');
    expect(after.rows[0]?.n).toBe(1);
    await runner.close();
  });
});

describe('runbook: semantic error', () => {
  it('carries the code and the candidates an operator needs', async () => {
    const engine = await createSqliteEngine({ path: ':memory:', readOnly: false });
    const runner = createRunner({ engine });
    const server = createMcpServer({ runner });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'query_metric', arguments: { model: MODEL, query: { metrics: ['margin'] } } },
    });
    expect(response?.error?.code).toBe(-32000);
    expect(String(response?.error?.message)).toContain('NL2C_E_');
    expect(response?.error?.data).toBeTruthy();
    await runner.close();
  });
});

describe('runbook: timeout', () => {
  it('aborts a query on the signal and reports a timeout code', async () => {
    const engine = await createSqliteEngine({ path: ':memory:', readOnly: false });
    const runner = createRunner({ engine });
    const controller = new AbortController();
    controller.abort();
    await expect(runner.sql('select 1', { signal: controller.signal })).rejects.toMatchObject({
      code: 'NL2C_E_TIMEOUT',
    });
    await runner.close();
  });
});

describe('runbook: trace verification failure', () => {
  it('tells an operator which event broke, and refuses to summarise it', () => {
    const sealed = sealTrace([
      { name: 'guard', startMs: 0, endMs: 1 },
      { name: 'execute', startMs: 1, endMs: 9 },
    ]);
    const edited = { ...sealed, events: sealed.events.map((event, index) => (index === 1 ? { ...event, endMs: 99 } : event)) };
    const verdict = verifyTrace(edited);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error('expected a broken trace');
    expect(verdict.reason).toBe('hash');
    expect(verdict.brokenAt).toBe(1);
    expect(replayTrace(edited).stages).toEqual([]);
  });
});

describe('runbook: version rollback', () => {
  it('keeps every package on one version, so a rollback is a single decision', () => {
    const packages = readdirSync(join(ROOT, 'packages'))
      .map((name) => JSON.parse(readFileSync(join(ROOT, 'packages', name, 'package.json'), 'utf8')) as {
        name: string;
        version: string;
      })
      .map((manifest) => ({ name: manifest.name, version: manifest.version }));
    // The count is the promise, not an incidental fact: another package is another thing to roll back,
    // and this runbook is where an operator reads how many there are. It went from nine to ten in round
    // 356, when the host arrived, and from ten to eleven in round 473, when the OpenTelemetry adapter
    // arrived — and the version set below is what makes the count survive the change.
    expect(packages).toHaveLength(11);
    const versions = new Set(packages.map((pkg) => pkg.version));
    expect([...versions]).toHaveLength(1);
    // Releasing `1.0.0` is a promise about the A1-A5 rules. A mixed workspace is
    // how that promise quietly stops being true.
    expect([...versions][0]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('lists each guide once, and links nothing that is not on disk', () => {
    // The round-69 bullet was listed twice, the second copy appended to the first on the same line,
    // so the index rendered as one 300-word run-on sentence. Nothing compared the list to itself: a
    // guide named twice is not a broken link, and a broken link was the only thing being checked.
    //
    // The property is about the *index*, not the file: a guide may also be named mid-sentence (guide
    // 66 is, twice, in prose about `GRAPH_RECIPE`), and that is a reference rather than a second
    // entry. So the check reads bullets only — and the floor keeps it from passing on an empty match.
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const bullets = readme.split('\n').filter((line) => line.startsWith('- ['));
    // Every link on a bullet, not the first one: the defect was two bullets glued onto one line,
    // which a `exec` reads as a single well-formed entry.
    const listed = bullets.flatMap((line) =>
      [...line.matchAll(/\]\((docs\/guide\/[0-9a-z-]+\.md)\)/gu)].map((match) => match[1] as string));
    expect(listed.length).toBeGreaterThan(30);
    expect(new Set(listed).size).toBe(listed.length);
    const missing = listed.filter((path) => !existsSync(join(ROOT, path)));
    expect(missing).toEqual([]);

    // And the other direction, which is the defect that lasted twenty-five rounds: 27 guides sat on
    // disk and were named nowhere in the index. Uniqueness and reachability both held — there were
    // no duplicates and no broken links — because the check only ever asked whether what the list
    // *said* was true, never whether the list was complete. A documentation index that omits a third
    // of its guides is not a smaller index, it is an index of a different product.
    const onDisk = readdirSync(join(ROOT, 'docs/guide'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `docs/guide/${name}`);
    expect([...listed].sort()).toEqual([...onDisk].sort());
  });

  it('records the public surface of all nine libraries, so a rollback is visible', () => {
    const surface = JSON.parse(readFileSync(join(ROOT, 'api-surface.json'), 'utf8')) as {
      packages?: Record<string, unknown>;
    };
    const recorded = surface.packages ?? (surface as unknown as Record<string, unknown>);
    const keys = Object.keys(recorded);
    // The snapshot also carries subpaths (`core/semantic`, `ai/graph`, `node/graph`), so the
    // check is that every library is represented, not that the key count is nine. `cli` is deliberately
    // absent: a binary has no export contract to break, and a host whose `main` a caller built against
    // would be a library with an unusual name.
    for (const name of ['spec', 'core', 'ai', 'node', 'chart', 'mcp', 'studio', 'devkit', 'openui']) {
      expect(keys, name).toContain(name);
    }
  });
});
