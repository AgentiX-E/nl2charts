/**
 * The multi-turn fetch transport, exercised against a real local HTTP server and a real zip.
 *
 * The pinned upstream files are hundreds of megabytes, so the test rewrites the exported source
 * table to tiny payloads with matching digests and checks the behaviour the script promises:
 * size and digest are verified before anything is kept, the three sources are retried on a
 * transient failure, only the twenty named databases are extracted, and a cache whose manifest
 * and files agree is accepted without a new download.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CACHE, DATABASE_ROOT, SOURCES, devDatabases, main } from '../eval/multi-turn-fetch.mjs';
import type { FetchSource } from '../eval/multi-turn-fetch.mjs';

const ORIGINAL: Record<'sparc' | 'cosql' | 'spider', FetchSource> = JSON.parse(JSON.stringify(SOURCES)) as Record<
  'sparc' | 'cosql' | 'spider',
  FetchSource
>;

const SPARC = JSON.stringify([{ db_id: 'b' }, { db_id: 'a' }, { db_id: 'b' }]);
const COSQL = JSON.stringify([{ database_id: 'a' }]);

const dirs: string[] = [];
const servers: Array<() => Promise<void>> = [];

afterEach(async () => {
  SOURCES.sparc = { ...ORIGINAL.sparc };
  SOURCES.cosql = { ...ORIGINAL.cosql };
  SOURCES.spider = { ...ORIGINAL.spider };
  for (const close of servers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'multi-turn-fetch-'));
  dirs.push(dir);
  return dir;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildZip(databases: readonly string[]): Buffer {
  const dir = workspace();
  mkdirSync(join(dir, 'spider'), { recursive: true });
  for (const db of databases) {
    mkdirSync(join(dir, 'spider', 'database', db), { recursive: true });
    writeFileSync(join(dir, 'spider', 'database', db, `${db}.sqlite`), `db:${db}`);
  }
  const archive = join(dir, 'spider.zip');
  execFileSync('zip', ['-qr', archive, 'spider'], { cwd: dir });
  return readFileSync(archive);
}

interface Route {
  status?: number;
  body: Buffer;
  failFirst?: boolean;
}

async function serve(routes: Record<string, Route>): Promise<string> {
  const seen = new Map<string, number>();
  const server = createServer((request, response) => {
    const path = request.url ?? '/';
    const route = routes[path];
    if (route === undefined) {
      response.writeHead(404);
      response.end('not found');
      return;
    }
    const count = (seen.get(path) ?? 0) + 1;
    seen.set(path, count);
    if (route.failFirst === true && count === 1) {
      response.writeHead(503);
      response.end('try later');
      return;
    }
    response.writeHead(route.status ?? 200);
    response.end(route.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${String(port)}`;
}

function pin(prefix: string, sparc: string, zip: Buffer): Record<'sparc' | 'cosql' | 'spider', FetchSource> {
  return {
    sparc: { file: 'sparc-dev.json', url: `${prefix}/sparc.json`, bytes: Buffer.byteLength(sparc), sha256: sha256(sparc) },
    cosql: { file: 'cosql-dev.json', url: `${prefix}/cosql.json`, bytes: Buffer.byteLength(COSQL), sha256: sha256(COSQL) },
    spider: { file: 'spider.zip', url: `${prefix}/spider.zip`, bytes: zip.length, sha256: sha256(zip) },
  };
}

function applySources(sources: Record<'sparc' | 'cosql' | 'spider', FetchSource>): void {
  SOURCES.sparc = sources.sparc;
  SOURCES.cosql = sources.cosql;
  SOURCES.spider = sources.spider;
}

describe('constants and devDatabases', () => {
  it('exports the pinned defaults and the oracle layout', () => {
    expect(ORIGINAL.sparc).toMatchObject({ file: 'sparc-dev.json', bytes: 360_855 });
    expect(ORIGINAL.cosql).toMatchObject({ file: 'cosql-dev.json', bytes: 3_783_440 });
    expect(ORIGINAL.spider).toMatchObject({ file: 'spider.zip', bytes: 206_211_357 });
    expect(ORIGINAL.sparc.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(DATABASE_ROOT).toBe('spider/database');
    expect(CACHE).toContain('multi-turn');
  });

  it('lists the unique database ids of the SParC dev file in sorted order', () => {
    const dir = workspace();
    const sparc = join(dir, 'sparc.json');
    writeFileSync(sparc, SPARC);
    expect(devDatabases(sparc)).toEqual(['a', 'b']);
    writeFileSync(sparc, '{}');
    expect(() => devDatabases(sparc)).toThrow(/SParC dev file is not an array/);
  });
});

describe('main', () => {
  it('refuses an unknown argument and a missing cache in offline mode', async () => {
    const cache = workspace();
    await expect(main(['--bogus'], cache)).rejects.toThrow(/unrecognized argument --bogus/);
    await expect(main(['--offline'], cache)).rejects.toThrow(/sparc-dev\.json is missing and --offline forbids downloading it/);
  });

  it('downloads, verifies, extracts the named databases and writes a manifest', async () => {
    const zip = buildZip(['a', 'b', 'c']);
    const prefix = await serve({
      '/sparc.json': { body: Buffer.from(SPARC) },
      '/cosql.json': { body: Buffer.from(COSQL) },
      '/spider.zip': { body: zip, failFirst: true },
    });
    applySources(pin(prefix, SPARC, zip));
    const cache = workspace();
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const first = await main([], cache);
    expect(first).toEqual({ cache, databases: ['a', 'b'], fetched: true });
    expect(logs.mock.calls.map((call) => String(call[0]))[0]).toContain('prepared 2 databases');
    expect(existsSync(join(cache, 'spider', 'database', 'a', 'a.sqlite'))).toBe(true);
    expect(existsSync(join(cache, 'spider', 'database', 'b', 'b.sqlite'))).toBe(true);
    expect(existsSync(join(cache, 'spider', 'database', 'c'))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(cache, 'manifest.json'), 'utf8')) as {
      spiderZip: { sha256: string; bytes: number };
      databases: string[];
      files: Record<string, number>;
    };
    expect(manifest.spiderZip).toEqual({ sha256: sha256(zip), bytes: zip.length });
    expect(manifest.databases).toEqual(['a', 'b']);
    expect(manifest.files).toEqual({ a: Buffer.byteLength('db:a'), b: Buffer.byteLength('db:b') });

    const second = await main(['--offline'], cache);
    expect(second).toEqual({ cache, databases: ['a', 'b'], fetched: false });
    expect(logs.mock.calls.map((call) => String(call[0]))).toContain(`multi-turn fetch: cache complete at ${cache} (2 databases)`);

    // A missing extracted file makes the manifest incomplete and extraction runs again.
    rmSync(join(cache, 'spider', 'database', 'a'), { recursive: true, force: true });
    const third = await main(['--offline'], cache);
    expect(third).toEqual({ cache, databases: ['a', 'b'], fetched: false });
    expect(existsSync(join(cache, 'spider', 'database', 'a', 'a.sqlite'))).toBe(true);

    // A manifest naming different databases is not accepted either.
    const drifted = JSON.parse(readFileSync(join(cache, 'manifest.json'), 'utf8')) as { databases: string[] };
    drifted.databases = ['b'];
    writeFileSync(join(cache, 'manifest.json'), JSON.stringify(drifted));
    await main(['--offline'], cache);
    expect(JSON.parse(readFileSync(join(cache, 'manifest.json'), 'utf8'))).toMatchObject({ databases: ['a', 'b'] });
  });

  it('re-extracts when the manifest is absent and accepts a complete cache with a valid manifest', async () => {
    const zip = buildZip(['a', 'b']);
    const prefix = await serve({
      '/sparc.json': { body: Buffer.from(SPARC) },
      '/cosql.json': { body: Buffer.from(COSQL) },
      '/spider.zip': { body: zip },
    });
    applySources(pin(prefix, SPARC, zip));
    const cache = workspace();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await main(['--offline'], cache).catch(() => undefined);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'sparc-dev.json'), SPARC);
    writeFileSync(join(cache, 'cosql-dev.json'), COSQL);
    writeFileSync(join(cache, 'spider.zip'), zip);
    const result = await main(['--offline'], cache);
    expect(result.databases).toEqual(['a', 'b']);
    expect(existsSync(join(cache, 'manifest.json'))).toBe(true);
  });

  it('refuses a cached source whose digest or size drifted', async () => {
    const cache = workspace();
    mkdirSync(cache, { recursive: true });
    const bytes = Buffer.from(`${SPARC} `);
    writeFileSync(join(cache, 'sparc-dev.json'), bytes);
    await expect(main(['--offline'], cache)).rejects.toThrow(/does not match the pinned size\/digest/);
  });

  it('retries a transient failure and then refuses wrong length, wrong digest and HTTP failures', async () => {
    const zip = buildZip(['a', 'b']);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    // Wrong byte length, served consistently: three attempts then the length error.
    {
      const prefix = await serve({
        '/sparc.json': { body: Buffer.from('short') },
        '/cosql.json': { body: Buffer.from(COSQL) },
        '/spider.zip': { body: zip },
      });
      const good = pin(prefix, SPARC, zip);
      applySources({ ...good, sparc: { ...good.sparc, bytes: 999 } });
      await expect(main([], workspace())).rejects.toThrow(/sparc-dev\.json read 5 bytes, expected 999/);
    }

    // Same length, wrong digest.
    {
      const wrong = 'x'.repeat(Buffer.byteLength(SPARC));
      const prefix = await serve({
        '/sparc.json': { body: Buffer.from(wrong) },
        '/cosql.json': { body: Buffer.from(COSQL) },
        '/spider.zip': { body: zip },
      });
      applySources(pin(prefix, SPARC, zip));
      await expect(main([], workspace())).rejects.toThrow(/sparc-dev\.json has sha256 [0-9a-f]{64}, expected/);
    }

    // Every request answered 503.
    {
      const prefix = await serve({
        '/sparc.json': { status: 503, body: Buffer.from('busy') },
        '/cosql.json': { body: Buffer.from(COSQL) },
        '/spider.zip': { body: zip },
      });
      applySources(pin(prefix, SPARC, zip));
      await expect(main([], workspace())).rejects.toThrow(/answered HTTP 503/);
    }

    // A missing route answers 404 and is refused the same way.
    {
      const prefix = await serve({});
      applySources(pin(prefix, SPARC, zip));
      await expect(main([], workspace())).rejects.toThrow(/answered HTTP 404/);
    }
  });

  it('refuses a zip that does not carry the database files the dev file names', async () => {
    const zip = buildZip(['a']);
    const prefix = await serve({
      '/sparc.json': { body: Buffer.from(SPARC) },
      '/cosql.json': { body: Buffer.from(COSQL) },
      '/spider.zip': { body: zip },
    });
    applySources(pin(prefix, SPARC, zip));
    await expect(main([], workspace())).rejects.toThrow(/did not contain spider\/database\/b\/b\.sqlite/);
  });

  it('refuses a cosql cache file that does not match its digest', async () => {
    const cache = workspace();
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'sparc-dev.json'), SPARC);
    writeFileSync(join(cache, 'cosql-dev.json'), '[]');
    await expect(main(['--offline'], cache)).rejects.toThrow(/does not match the pinned size\/digest/);
  });

  it('refuses a spider cache archive that does not match its digest', async () => {
    const cache = workspace();
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'sparc-dev.json'), SPARC);
    writeFileSync(join(cache, 'cosql-dev.json'), COSQL);
    writeFileSync(join(cache, 'spider.zip'), 'not a zip');
    await expect(main(['--offline'], cache)).rejects.toThrow(/does not match the pinned size\/digest/);
  });
});
