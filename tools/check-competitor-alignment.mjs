#!/usr/bin/env node
/**
 * Refuse a competitor dispatch whose two arms would score different question sets.
 *
 * Round 242 found the expensive version of this bug: `eval/bird/run.ts` ignored `BIRD_EXCLUDE_DBS`,
 * so our arm ran the full 498 questions while the coordinates file declared a 346-question subset.
 * `score.ts` then printed `NOT COMPARABLE` — after the 55-minute BGE index and a thousand model
 * calls were already spent. The fix in `run.ts` stops the mismatch; this guard stops the waste: it
 * runs in the workflow between "declare coordinates" and "run the competitor pipeline" and fails
 * closed, in seconds, before any money is spent.
 *
 * The hash is deliberately a local reimplementation of `questionSetHash` in coordinates.ts: this
 * tool is plain Node (no tsx) so the workflow can call it without a transpiler, and it reads two
 * JSON files, never the scorer module. A test pins byte-for-byte agreement with the scorer hash on
 * real and edge-case id sets, so the two copies cannot drift silently.
 *
 *   node tools/check-competitor-alignment.mjs --ours eval/out/bird-eval.json \
 *        --coordinates eval/out/competitors/opensearch-sql-coordinates.json
 *   node tools/check-competitor-alignment.mjs --self-test
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** The same normalization as coordinates.ts: dedupe, numeric ascending sort, comma join, sha256[:16]. */
export function questionSetHashLocal(ids) {
  const unique = [...new Set(ids)].sort((left, right) => Number(left) - Number(right));
  return createHash('sha256').update(unique.join(',')).digest('hex').slice(0, 16);
}

/** Our arm's asked ids live in bird-eval.json's `cases[].id` (strings from the question id). */
export function extractOursIds(report) {
  const ids = (report?.cases ?? []).map((entry) => Number(entry.id));
  if (ids.length === 0) throw new Error('bird-eval.json has no cases; refusing to guard an empty arm');
  if (ids.some((id) => !Number.isFinite(id))) throw new Error('bird-eval.json has a non-numeric case id');
  return ids;
}

/** Coordinates declare the competitor's question set under `questionIds`. */
export function extractCoordinatesIds(coords) {
  const ids = coords?.questionIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('coordinates file has no questionIds; refusing to guard an empty declaration');
  }
  if (ids.some((id) => !Number.isFinite(Number(id)))) {
    throw new Error('coordinates file has a non-numeric question id');
  }
  return ids.map(Number);
}

/** Compare the two sides by set hash so file order and duplicates cannot fake agreement. */
export function alignmentVerdict(oursIds, coordinatesIds) {
  const oursHash = questionSetHashLocal(oursIds);
  const coordinatesHash = questionSetHashLocal(coordinatesIds);
  return {
    aligned: oursHash === coordinatesHash,
    oursHash,
    coordinatesHash,
    oursCount: new Set(oursIds).size,
    coordinatesCount: new Set(coordinatesIds).size,
  };
}

/** One sentence for the runner log, naming both hashes so the mismatch is diagnosable. */
export function message(verdict) {
  if (verdict.aligned) {
    return `check-competitor-alignment: aligned (${verdict.oursCount} questions, hash ${verdict.oursHash})`;
  }
  return (
    `check-competitor-alignment: NOT COMPARABLE -- our arm has ${verdict.oursCount} questions ` +
    `(hash ${verdict.oursHash}) but coordinates declare ${verdict.coordinatesCount} ` +
    `(hash ${verdict.coordinatesHash}); refusing to dispatch before the BGE index`
  );
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Parse the two required paths; returns null (with a logged reason) when they are missing. */
function paths(argv) {
  let ours;
  let coordinates;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--ours') ours = argv[++index];
    else if (argv[index] === '--coordinates') coordinates = argv[++index];
  }
  if (!ours || !coordinates) {
    console.error('check-competitor-alignment: --ours and --coordinates are both required');
    return null;
  }
  return { ours, coordinates };
}

/** Entry point, exported so a test can drive the CLI with synthetic files. */
export function main(argv = process.argv.slice(2)) {
  const pair = paths(argv);
  if (pair === null) return 1;
  try {
    const verdict = alignmentVerdict(
      extractOursIds(readJson(pair.ours)),
      extractCoordinatesIds(readJson(pair.coordinates)),
    );
    console.log(message(verdict));
    return verdict.aligned ? 0 : 1;
  } catch (error) {
    console.error(`check-competitor-alignment: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function selfTest() {
  const checks = [];
  const check = (name, ok) => checks.push({ name, ok });
  // Dedupe + sort: [3,1,2] and [2,2,1,3,3] normalize to the same set.
  check('dedupe and sort are stable', questionSetHashLocal([3, 1, 2]) === questionSetHashLocal([2, 2, 1, 3, 3]));
  check('order does not matter', questionSetHashLocal([5, 9, 12]) === questionSetHashLocal([12, 5, 9]));
  check('different sets disagree', questionSetHashLocal([1, 2]) !== questionSetHashLocal([1, 2, 3]));
  check('aligned verdict passes', alignmentVerdict([5, 9, 12], [12, 5, 9]).aligned === true);
  check('subset mismatch fails', alignmentVerdict([1, 2, 3], [1, 2]).aligned === false);
  check('mismatch message names NOT COMPARABLE', /NOT COMPARABLE/.test(message(alignmentVerdict([1, 2], [1]))));
  check('empty cases fail closed', (() => { try { extractOursIds({ cases: [] }); return false; } catch { return true; } })());
  check('missing questionIds fail closed', (() => { try { extractCoordinatesIds({}); return false; } catch { return true; } })());
  check('missing arg fails closed', main(['--ours', 'x']) === 1);
  const ok = checks.every((entry) => entry.ok);
  console.log(JSON.stringify({ selfTest: checks, ok }, null, 1));
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  process.exit(argv.includes('--self-test') ? selfTest() : main(argv));
}
