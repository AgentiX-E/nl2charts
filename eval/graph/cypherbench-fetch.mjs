#!/usr/bin/env node
/**
 * Fetch the released CypherBench assets a real run needs.
 *
 * Three files per graph: the corpus (shared by all seven), the schema, and the graph archive. The
 * corpus is 10.5 MB and the archives run from 1.3 MB (`flight_accident`) to 695 MB (`politics`), so
 * a fetch that silently truncated would produce a graph that loads and answers differently — the
 * worst kind of wrong, because it produces a number.
 *
 * `HF_ENDPOINT` exists because the upstream host is not reachable from every network. The mirror
 * serves the same bytes; the script prints the size it received and refuses a response that is not
 * the size the endpoint declared, which is the check that makes a mirror trustworthy rather than
 * merely available.
 *
 *   node eval/graph/cypherbench-fetch.mjs --dir /tmp/cb --graph nba --corpus
 *   node eval/graph/cypherbench-fetch.mjs --dir /tmp/cb --train
 *   node eval/graph/cypherbench-fetch.mjs --dir /tmp/cb --graph politics
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const ENDPOINT = process.env.HF_ENDPOINT ?? 'https://huggingface.co';
const REPO = 'datasets/megagonlabs/cypherbench/resolve/main';

const GRAPHS = ['movie', 'politics', 'fictional_character', 'geography', 'company', 'nba', 'flight_accident'];

function arg(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function fetchTo(url, path, attempts = 3) {
  if (existsSync(path) && statSync(path).size > 0) {
    console.log(`have ${path} (${(statSync(path).size / 1e6).toFixed(1)} MB)`);
    return;
  }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
      const declared = Number(response.headers.get('content-length') ?? 0);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(`${path}.part`));
      const received = statSync(`${path}.part`).size;
      if (declared > 0 && received !== declared) {
        throw new Error(`truncated: ${received} of ${declared} bytes`);
      }
      renameSync(`${path}.part`, path);
      console.log(`fetched ${path} (${(received / 1e6).toFixed(1)} MB)`);
      return;
    } catch (error) {
      console.warn(`attempt ${attempt}/${attempts} for ${url} failed: ${error.message}`);
      if (attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
    }
  }
}

async function main() {
  const dir = arg('--dir');
  const graph = arg('--graph');
  const wantCorpus = process.argv.includes('--corpus');
  const wantTrain = process.argv.includes('--train');
  if (dir === undefined) throw new Error('--dir is required');
  if (graph !== undefined && !GRAPHS.includes(graph)) {
    throw new Error(`--graph must be one of ${GRAPHS.join(', ')}`);
  }
  mkdirSync(dir, { recursive: true });
  if (wantCorpus) {
    await fetchTo(`${ENDPOINT}/${REPO}/test.json`, join(dir, 'test.json'));
  }
  // The training split is a separate file and a separate decision: only the exemplar arm reads it,
  // and a job that fetched 45.6 MB for an arm that never opens it would be paying for a corpus in
  // job time as well as in disk.
  if (wantTrain) {
    await fetchTo(`${ENDPOINT}/${REPO}/train.json`, join(dir, 'train.json'));
  }
  if (graph === undefined) return;
  await fetchTo(`${ENDPOINT}/${REPO}/graphs/schemas/${graph}_schema.json`, join(dir, `${graph}_schema.json`));
  await fetchTo(`${ENDPOINT}/${REPO}/graphs/simplekg/${graph}_simplekg.json`, join(dir, `${graph}_simplekg.json`));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
