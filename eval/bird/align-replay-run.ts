/**
 * CLI driver for the post-hoc alignment replay.
 *
 * Reads a dispatched BIRD artifact, replays the product's zero-LLM `alignSqlValues` over each
 * cached prediction using the real database's own values as hints, and judges before/after
 * against the same SQLite oracle. No key, no network, no model call: both the embeddings (hash)
 * and the verdicts (cached SQL re-executed locally) are reproducible offline. The output artifact
 * carries the paired EX, the exact McNemar p and every rewrite for audit.
 *
 *   pnpm bench:bird:align <artifact.json> [--out <path>] [--arm <name>]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHashEmbeddingProvider } from '@agentix-e/nl2charts-ai';
import { createOracle, type Oracle } from './oracle.js';
import {
  replayAll,
  type PairedVerdict,
  type ReplayRow,
} from './align-replay.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);
const ORACLE_SCRIPT = resolve(ROOT, 'eval/bird/oracle.py');
const DB_ROOT = resolve(ROOT, 'eval/.cache/bird/dev/dev_20240627/dev_databases');

/** A row in the dispatched artifact, projected down to what a replay needs. */
interface ArtifactCase {
  readonly arm?: unknown;
  readonly id?: unknown;
  readonly sql?: unknown;
  readonly gold?: unknown;
  readonly passed?: unknown;
  readonly asked?: unknown;
}

/** The on-disk shape of the replay artifact. */
export interface AlignmentArtifact {
  readonly source: string;
  readonly arm: string;
  readonly generatedAt: string;
  readonly provider: string;
  readonly judge: string;
  readonly pair: PairedVerdict;
  readonly alignable: number;
  readonly changed: number;
  readonly records: readonly { readonly id: string; readonly column: string; readonly from: string; readonly to: string }[];
  readonly note: string;
}

/** Read the rows of one arm out of a dispatched artifact, keeping only runnable statements. */
export function rowsFromArtifact(json: unknown, arm: string): ReplayRow[] {
  const root = json as { readonly cases?: readonly ArtifactCase[] };
  const cases = root.cases ?? [];
  const rows: ReplayRow[] = [];
  for (const entry of cases) {
    if (entry.arm !== undefined && entry.arm !== arm) continue;
    if (typeof entry.id !== 'string' || typeof entry.sql !== 'string' || typeof entry.gold !== 'string') continue;
    const db = (entry.asked as { readonly db?: unknown } | undefined)?.db;
    if (typeof db !== 'string') continue;
    rows.push({ id: entry.id, db, sql: entry.sql, gold: entry.gold, passed: entry.passed === true });
  }
  return rows;
}

/** All distinct string values of a column across every table that has it. */
export async function lookupColumn(oracle: Oracle, db: string, column: string): Promise<readonly string[]> {
  const tables = await oracle.run(db, "SELECT name FROM sqlite_master WHERE type='table'");
  if (!tables.ok) return [];
  const quoted = `"${column.replace(/"/g, '""')}"`;
  const values = new Set<string>();
  for (const row of tables.rows) {
    const table = row[0];
    if (typeof table !== 'string') continue;
    const name = `"${table.replace(/"/g, '""')}"`;
    const result = await oracle.run(db, `SELECT DISTINCT ${quoted} FROM ${name} WHERE ${quoted} IS NOT NULL`);
    if (!result.ok) continue;
    for (const cell of result.rows) {
      if (typeof cell[0] === 'string') values.add(cell[0] as string);
    }
  }
  return [...values];
}

/** Case-sensitive set equality, the same verdict BIRD's EX judge applies to two result sets. */
function tupleKey(rows: readonly (readonly unknown[])[]): string {
  // BIRD's EX compares result *sets*: two identical rows are one row. Without the dedup the
  // local judge marks a prediction wrong whenever the statement fans out a duplicate tuple,
  // which the dispatched judge accepted — a reader bug that would corrupt the paired reading.
  const keys = rows.map((row) => row.map((cell) => (cell === null ? 'NULL' : String(cell))).join('\u0001'));
  return [...new Set(keys)].sort().join('\u0002');
}

/** Re-execute both statements and compare their result sets. */
export async function judgeSql(oracle: Oracle, db: string, sql: string, gold: string): Promise<boolean> {
  const predicted = await oracle.run(db, sql);
  const expected = await oracle.run(db, gold);
  return predicted.ok && expected.ok && tupleKey(predicted.rows) === tupleKey(expected.rows);
}

/** CLI entry, kept in one function so the effective work is observable in-process. */
export async function dispatch(
  args: readonly string[],
  deps: {
    readonly oracle?: Oracle;
    /** Factory for the owned Oracle, injectable so the close path is testable without a subprocess. */
    readonly oracleFactory?: () => Oracle;
    readonly read?: typeof readFileSync;
    readonly write?: typeof writeFileSync;
  } = {},
): Promise<AlignmentArtifact> {
  const input = args[0];
  if (input === undefined) throw new Error('usage: align-replay-run.ts <artifact.json> [--arm <name>] [--out <path>]');
  const option = (name: string, fallback: string): string => {
    const at = args.indexOf(name);
    return at >= 0 && args[at + 1] !== undefined ? (args[at + 1] as string) : fallback;
  };
  const arm = option('--arm', 'inline+evidence');
  const out = option('--out', resolve(ROOT, 'eval/out/align-replay-dev.json'));

  const json = JSON.parse((deps.read ?? readFileSync)(resolve(input), 'utf8')) as unknown;
  const rows = rowsFromArtifact(json, arm);
  const ownOracle = deps.oracle === undefined;
  const oracle = deps.oracle ?? (deps.oracleFactory?.() ?? createOracle(ORACLE_SCRIPT, DB_ROOT));
  try {
    const result = await replayAll({
      rows,
      provider: createHashEmbeddingProvider(),
      lookup: (db, column) => lookupColumn(oracle, db, column),
      judge: (db, sql, gold) => judgeSql(oracle, db, sql, gold),
    });
    const artifact: AlignmentArtifact = {
      source: resolve(input),
      arm,
      generatedAt: new Date().toISOString(),
      provider: 'hash',
      judge: 'sqlite-result-set-equality',
      pair: result.pair,
      alignable: result.alignable,
      changed: result.changed,
      records: result.records,
      note: 'Post-hoc alignment replay over cached predictions. Zero LLM, zero key, offline. EX is SQLite result-set equality; the McNemar test is two-sided exact on discordant pairs.',
    };
    (deps.write ?? writeFileSync)(out, `${JSON.stringify(artifact, null, 2)}\n`);
    console.log(`align replay: ${result.pair.before}/${rows.length} -> ${result.pair.after}/${rows.length} ` +
      `(+${result.pair.net}, ${result.pair.gained} gained / ${result.pair.lost} lost, p=${result.pair.p.toFixed(6)}), ` +
      `${result.changed} rewritten, ${result.alignable} alignable`);
    return artifact;
  } finally {
    if (ownOracle) await oracle.close();
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await dispatch(process.argv.slice(2));
}
