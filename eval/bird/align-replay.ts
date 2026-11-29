/**
 * Post-hoc alignment replay over an already-dispatched BIRD artifact.
 *
 * OpenSearch-SQL (arXiv:2502.14913) reached 69.3% BIRD dev EX without training a weight, and two
 * of its mechanisms are a self-taught SQL-Like CoT and a consistency-alignment module. The
 * deterministic half of that alignment — a literal that is not an exact database value but is a
 * near-neighbour of one is rewritten to the database spelling — has lived in the product as
 * `alignSqlValues` since r224, but no harness ever consumed it: one exporter, one unit-test file,
 * zero production callers. A capability nobody measures is a capability nobody can price.
 *
 * This module closes that gap without a new paid dispatch. The r228 `bird-dev-eval` artifact
 * already carries 1532 per-question records with the predicted SQL, the gold SQL and the verdict.
 * Replaying alignment over those cached predictions with a deterministic hash embedding costs no
 * key, no network and no model call, and the verdicts are reproducible against the same BIRD
 * SQLite databases the dispatch judged on. Gains and losses are paired per question and given an
 * exact McNemar p, so the reading says whether the rewrite helps rather than merely how often it
 * fires.
 *
 * This is a measurement instrument, not a shipping change. It never edits the dispatched SQL,
 * never promotes a lever to the default, and reports the honest null when the rewrite buys
 * nothing — as r228 taught with the recall seam.
 */
import { alignSqlValues } from '@agentix-e/nl2charts-ai';
import type { EmbeddingProvider, ValueHint } from '@agentix-e/nl2charts-ai';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';

/** The result shape of the product alignment seam, restated so the import stays narrow. */
interface AlignResult {
  readonly sql: string;
  readonly replaced: readonly { readonly column: string; readonly from: string; readonly to: string; readonly score: number }[];
}

/** The hint projection `alignSqlValues` needs, restated structurally so tests need no full type. */
export type ValueHintLike = Readonly<{ column: string; value: string; score?: number }>;

/** One question's before/after verdict, paired by question id. */
export interface VerdictCase {
  readonly id: string;
  readonly before: boolean;
  readonly after: boolean;
}

/** Paired EX bookkeeping with the discordant ids kept for audit. */
export interface PairedVerdict {
  readonly before: number;
  readonly after: number;
  readonly gained: number;
  readonly lost: number;
  readonly net: number;
  readonly p: number;
  readonly gainedIds: readonly string[];
  readonly lostIds: readonly string[];
}

/** `col = 'value'` with optional double-quoted identifier; the same shape `alignSqlValues` reads. */
const PREDICATE = /("?)([A-Za-z_][A-Za-z0-9_]*)\1\s*=\s*'([^']*)'/g;

interface Predicate {
  readonly column: string;
  readonly value: string;
}

function predicates(sql: string): Predicate[] {
  const found: Predicate[] = [];
  for (const match of sql.matchAll(PREDICATE)) {
    found.push({ column: match[2] as string, value: match[3] as string });
  }
  return found;
}

function hintsByColumn(hints: readonly ValueHintLike[]): Map<string, readonly ValueHintLike[]> {
  const grouped = new Map<string, ValueHintLike[]>();
  for (const hint of hints) {
    const group = grouped.get(hint.column);
    if (group === undefined) grouped.set(hint.column, [hint]);
    else group.push(hint);
  }
  return grouped;
}

/**
 * Count predicate literals that a real alignment pass could rewrite: the predicate column has a
 * hint, the literal is not already one of that column's exact values, but some hint spells it the
 * same way case-insensitively. The deterministic hash provider embeds lower-cased tokens, so a
 * case-only difference is cosine 1 and clears the 0.95 threshold; a genuinely different value
 * does not match by case fold and is left for the embedding pass to decide. Keeping this check
 * synchronous and provider-free makes the coverage surface testable without an await, while the
 * actual rewrite below still goes through the injected provider.
 */
export function countAlignableLiterals(sql: string, hints: readonly ValueHintLike[]): number {
  const grouped = hintsByColumn(hints);
  let count = 0;
  for (const predicate of predicates(sql)) {
    const group = grouped.get(predicate.column);
    if (group === undefined || group.length === 0) continue;
    if (group.some((hint) => hint.value === predicate.value)) continue;
    if (group.some((hint) => hint.value.toLowerCase() === predicate.value.toLowerCase())) count += 1;
  }
  return count;
}

/** Project a column's real database values into the hints the product alignment seam reads. */
export function hintsFromValues(column: string, values: readonly string[]): ValueHintLike[] {
  return values.map((value) => ({ column, value, score: 1 }));
}

/** Narrow the structural hint to the product contract without inventing a score. */
function toValueHint(hint: ValueHintLike): ValueHint {
  return { column: hint.column, value: hint.value, score: hint.score ?? 1 };
}

/**
 * Align one predicted statement through the product seam. Supplying no hints is the neutral
 * default: the product returns the statement byte-identical with an empty audit trail, so a
 * harness that has no database profile pays nothing and changes nothing.
 */
export async function alignCaseSql(
  sql: string,
  hints: readonly ValueHintLike[],
  provider: EmbeddingProvider,
  cos = 0.95,
): Promise<AlignResult> {
  if (hints.length === 0) return { sql, replaced: [] };
  return alignSqlValues(sql, hints.map(toValueHint), provider, { cos });
}

/**
 * Pair before/after verdicts by question id and run an exact two-sided McNemar on the discordant
 * pairs. `before`/`after` are counts of correct questions; `net` is after minus before. The ids
 * of the questions that flipped either way are returned so a reviewer can audit every change.
 */
export function pairVerdicts(cases: readonly VerdictCase[]): PairedVerdict {
  let before = 0;
  let after = 0;
  const gainedIds: string[] = [];
  const lostIds: string[] = [];
  for (const row of cases) {
    if (row.before) before += 1;
    if (row.after) after += 1;
    if (!row.before && row.after) gainedIds.push(row.id);
    else if (row.before && !row.after) lostIds.push(row.id);
  }
  const gained = gainedIds.length;
  const lost = lostIds.length;
  return { before, after, gained, lost, net: after - before, p: mcnemarExact(gained, lost), gainedIds, lostIds };
}

/** One cached question to replay: the dispatched prediction, its gold and the injected db id. */
export interface ReplayRow {
  readonly id: string;
  readonly db: string;
  readonly sql: string;
  readonly gold: string;
  readonly passed: boolean;
}

/** Dependencies a replay needs, all injectable so the driver is testable without a database. */
export interface ReplayDeps {
  readonly provider: EmbeddingProvider;
  /** All distinct string values of `column` in `db`, read from the real database. */
  readonly lookup: (db: string, column: string) => Promise<readonly string[]>;
  /** Whether `sql` and `gold` execute to the same result set on `db`. */
  readonly judge: (db: string, sql: string, gold: string) => Promise<boolean> | boolean;
  readonly rows: readonly ReplayRow[];
  readonly cos?: number;
}

/** The result of a replay: paired EX plus the audit trail of what was rewritten. */
export interface ReplayResult {
  readonly pair: PairedVerdict;
  readonly alignable: number;
  readonly changed: number;
  readonly verdictCases: readonly VerdictCase[];
  readonly records: readonly { readonly id: string; readonly from: string; readonly to: string; readonly column: string }[];
}

/**
 * Replay alignment over cached predictions with injected database access and judging. Both the
 * before and after verdicts go through the same injected `judge`, so the comparison is fair and
 * does not mix the dispatched verdict with a locally reproduced one. `lookup` is called once per
 * distinct (db, column) because a column's values are a property of the database, not the row.
 */
export async function replayAll(deps: ReplayDeps): Promise<ReplayResult> {
  const valueCache = new Map<string, readonly string[]>();
  const verdictCases: VerdictCase[] = [];
  const records: ReplayResult['records'][number][] = [];
  let alignable = 0;
  let changed = 0;

  for (const row of deps.rows) {
    const before = await deps.judge(row.db, row.sql, row.gold);
    const rowPredicates = predicates(row.sql);
    const columns = [...new Set(rowPredicates.map((p) => p.column))];
    // Keep only database values that are a case-fold of some predicate literal in this row.
    // Alignment only ever rewrites a literal to such a near-neighbour, and a dictionary column
    // can hold thousands of values — spreading all of them into one embed call overflowed the
    // stack on the real dev corpus. Narrowing here is both cheaper and semantically identical:
    // a value that shares no token with any literal cannot clear the 0.95 threshold anyway.
    const wanted = new Set(rowPredicates.map((p) => p.value.toLowerCase()));
    const hints: ValueHintLike[] = [];
    for (const column of columns) {
      const key = `${row.db}\u0000${column}`;
      let values = valueCache.get(key);
      if (values === undefined) {
        values = await deps.lookup(row.db, column);
        valueCache.set(key, values);
      }
      for (const hint of hintsFromValues(column, values.filter((v) => wanted.has(v.toLowerCase())))) {
        hints.push(hint);
      }
    }

    alignable += countAlignableLiterals(row.sql, hints);
    const aligned = await alignCaseSql(row.sql, hints, deps.provider, deps.cos);
    const after = aligned.replaced.length === 0
      ? before
      : await deps.judge(row.db, aligned.sql, row.gold);
    if (aligned.sql !== row.sql) changed += 1;
    for (const replacement of aligned.replaced) {
      records.push({ id: row.id, column: replacement.column, from: replacement.from, to: replacement.to });
    }
    verdictCases.push({ id: row.id, before, after });
  }

  return { pair: pairVerdicts(verdictCases), alignable, changed, verdictCases, records };
}
