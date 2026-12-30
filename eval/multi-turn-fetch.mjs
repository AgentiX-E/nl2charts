#!/usr/bin/env node
/**
 * Fetch the frozen inputs the multi-turn arm reads: SParC dev, CoSQL dev and the twenty Spider
 * databases they execute against.
 *
 * Every byte is pinned by size and SHA-256, because the arm's whole claim is that both arms were
 * asked the same questions on the same data: a silently changed file would produce a reading that
 * looks like a result rather than like a different experiment. The three archives live on Hugging
 * Face at the same paths the round-464 digest was taken from; `eval/multi-turn-ceiling.ts` checks
 * the dev files against the committed artifact again before any model call, so this script is a
 * transport, not the trust anchor.
 *
 * The Spider archive is 206 MB because it carries 372 databases; only the twenty dev databases —
 * the ones both dev files name — are extracted, so the cache stays small enough for the runner's
 * actions cache. Extraction is idempotent: a cache already holding the manifest and all twenty
 * files is accepted without touching the network.
 *
 *   node eval/multi-turn-fetch.mjs
 *   node eval/multi-turn-fetch.mjs --offline
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const CACHE = process.env.MULTI_TURN_CACHE ?? join(ROOT, 'eval/.cache/multi-turn');

export const SOURCES = {
  sparc: {
    file: 'sparc-dev.json',
    url: 'https://huggingface.co/datasets/aherntech/sparc/resolve/main/dev.json',
    bytes: 360_855,
    sha256: 'cef2fd558edb6a3824fe4528496a1966fd76a75c05a1d277f50ef6781aab07d8',
  },
  cosql: {
    file: 'cosql-dev.json',
    url: 'https://huggingface.co/datasets/avandar2024/cosql/resolve/main/sql_state_tracking/cosql_dev.json',
    bytes: 3_783_440,
    sha256: 'fd93ff8534f1fb4031b1ff52e8520c98aa8d082162599061e753b44ea26ce96d',
  },
  spider: {
    file: 'spider.zip',
    url: 'https://huggingface.co/datasets/cllm/spider/resolve/main/spider.zip',
    bytes: 206_211_357,
    sha256: '68fc3350f87c0c78431203d7fbd118500278e518011b7c2df187083c8415062c',
  },
};

/** The oracle's layout: `<root>/<db>/<db>.sqlite`, so the extraction root is `spider/database`. */
export const DATABASE_ROOT = 'spider/database';

function digestOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function download(source, target) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(source.url, { redirect: 'follow' });
      if (!response.ok) throw new Error(`${source.url} answered HTTP ${String(response.status)}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length !== source.bytes) {
        throw new Error(`${source.file} read ${String(buffer.length)} bytes, expected ${String(source.bytes)}`);
      }
      const digest = digestOf(buffer);
      if (digest !== source.sha256) {
        throw new Error(`${source.file} has sha256 ${digest}, expected ${source.sha256}`);
      }
      mkdirSync(dirname(target), { recursive: true });
      const temp = `${target}.part`;
      writeFileSync(temp, buffer);
      renameSync(temp, target);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function ensureSource(name, cache, offline) {
  const source = SOURCES[name];
  const target = join(cache, source.file);
  if (existsSync(target)) {
    const bytes = readFileSync(target);
    if (bytes.length === source.bytes && digestOf(bytes) === source.sha256) return { path: target, fetched: false };
    throw new Error(`${target} is present but does not match the pinned size/digest; remove it and rerun`);
  }
  if (offline) throw new Error(`${target} is missing and --offline forbids downloading it`);
  await download(source, target);
  return { path: target, fetched: true };
}

/** The dev database ids both dev files name, in sorted order. */
export function devDatabases(sparcPath) {
  const dialogues = JSON.parse(readFileSync(sparcPath, 'utf8'));
  if (!Array.isArray(dialogues)) throw new Error('SParC dev file is not an array');
  return [...new Set(dialogues.map((dialogue) => dialogue.db_id))].sort();
}

function extractDatabases(zipPath, cache, databases) {
  const root = join(cache, DATABASE_ROOT);
  const entries = databases.map((db) => `spider/database/${db}/${db}.sqlite`);
  for (const db of databases) rmSync(join(root, db), { recursive: true, force: true });
  let unzipFailed = false;
  try {
    execFileSync('unzip', ['-qo', zipPath, ...entries, '-d', cache], { stdio: 'inherit' });
  } catch {
    // `unzip` exits non-zero when an entry is missing; the per-database check below names the
    // entry that was absent, which is more actionable than the archive tool's exit code.
    unzipFailed = true;
  }
  const files = {};
  for (const db of databases) {
    const file = join(root, db, `${db}.sqlite`);
    if (!existsSync(file)) throw new Error(`spider.zip did not contain spider/database/${db}/${db}.sqlite`);
    files[db] = statSync(file).size;
  }
  if (unzipFailed) throw new Error(`unzip failed on ${zipPath} even though every requested file exists`);
  return files;
}

export async function main(argv = process.argv.slice(2), cache = CACHE) {
  const offline = argv.includes('--offline');
  const unknown = argv.filter((item) => item !== '--offline');
  if (unknown.length > 0) throw new Error(`unrecognized argument ${unknown[0]}`);

  const sparc = await ensureSource('sparc', cache, offline);
  const cosql = await ensureSource('cosql', cache, offline);
  const spider = await ensureSource('spider', cache, offline);

  const databases = devDatabases(sparc.path);
  const manifestPath = join(cache, 'manifest.json');
  const root = join(cache, DATABASE_ROOT);
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const complete =
      manifest.spiderZip?.sha256 === SOURCES.spider.sha256 &&
      JSON.stringify(manifest.databases) === JSON.stringify(databases) &&
      databases.every((db) => existsSync(join(root, db, `${db}.sqlite`)));
    if (complete) {
      console.log(`multi-turn fetch: cache complete at ${cache} (${String(databases.length)} databases)`);
      return { cache, databases, fetched: sparc.fetched || cosql.fetched || spider.fetched };
    }
  }

  const files = extractDatabases(spider.path, cache, databases);
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        sparc: { sha256: SOURCES.sparc.sha256, bytes: SOURCES.sparc.bytes },
        cosql: { sha256: SOURCES.cosql.sha256, bytes: SOURCES.cosql.bytes },
        spiderZip: { sha256: SOURCES.spider.sha256, bytes: SOURCES.spider.bytes },
        databases,
        files,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `multi-turn fetch: prepared ${String(databases.length)} databases at ${root} ` +
      `(sparc ${sparc.fetched ? 'downloaded' : 'cached'}, cosql ${cosql.fetched ? 'downloaded' : 'cached'}, ` +
      `spider.zip ${spider.fetched ? 'downloaded' : 'cached'})`,
  );
  return { cache, databases, fetched: sparc.fetched || cosql.fetched || spider.fetched };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`multi-turn fetch: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
