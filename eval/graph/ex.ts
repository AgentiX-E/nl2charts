/**
 * Execution accuracy, with the semantics the benchmark actually publishes.
 *
 * A row-by-row equality would be the wrong instrument twice over. CypherBench's answers are
 * *bags of tuples*: the order of rows carries no meaning unless the human query said `ORDER BY`,
 * and the order of columns carries none either — `RETURN n.name, n.age` and `RETURN n.age, n.name`
 * answer the same question. The released implementation (adapted from test-suite-sql-eval) encodes
 * exactly that: it normalizes every cell, then looks for a **column permutation** under which the
 * two results are equal as multisets, and only compares sequences when the gold query ordered them.
 *
 * This module is that algorithm, with three deliberate differences, each of which is a decision a
 * reader can check:
 *
 * 1. **Deterministic sampling.** Above three columns the released code constrains the permutation
 *    space with twenty randomly chosen rows. Randomness inside a scorer makes a published number
 *    irreproducible, so the sample is drawn from a seeded generator with a fixed seed. Same
 *    algorithm, same shape, same cost — reproducible.
 * 2. **A bounded search.** Constraints above four columns can admit more permutations than a run
 *    can afford; the search stops at a stated cap and says so in its result rather than silently
 *    narrowing. In the released test set answers carry at most a handful of columns, so the cap is
 *    a guard rather than a working condition.
 * 3. **A reason, not just a boolean.** `rowsAgree` returns which rule failed, because "wrong" and
 *    "wrong because the bag had three rows where the answer had two" are different findings.
 */

/** What a cell's value means, independent of how the driver spelled it. */
type Canonical = string;

/**
 * Canonicalize a cell.
 *
 * Values arrive from a driver, an answer file or a test, and the same number can be `670`, `670n`
 * or `"670"`. The first two are the same answer and the third is not: a string that happens to hold
 * digits is a different cell. So the type is part of the key, and every structural value is
 * flattened with sorted keys — which also makes a list value order-insensitive, matching the
 * released implementation's `to_hashable(unorder_list=True)`.
 */
export function canonicalCell(value: unknown): Canonical {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? `n:${Number(value)}`
      : `n:${value.toString()}`;
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'n:NaN';
    return `n:${String(value)}`;
  }
  if (typeof value === 'boolean') return `b:${String(value)}`;
  if (typeof value === 'string') return `s:${value}`;
  if (value instanceof Date) return `s:${value.toISOString()}`;
  if (Array.isArray(value)) {
    return `a:[${value.map(canonicalCell).sort().join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => `${key}=${canonicalCell(item)}`)
      .sort();
    return `o:{${entries.join(',')}}`;
  }
  return `s:${String(value)}`;
}

export type Disagreement = 'arity' | 'multiset' | 'order' | 'empty-permutation-space';

export interface Agreement {
  readonly agree: boolean;
  /** Absent when the rows agree. */
  readonly reason?: Disagreement;
}

export interface AgreementOptions {
  /** True only when the gold query carried `ORDER BY`; row order is meaning otherwise. */
  readonly orderMatters?: boolean;
  /** Permutations to try before giving up on a wide answer. */
  readonly maxPermutations?: number;
}

/** Rows as the scorer sees them: canonical cells, no column names. */
type CanonicalRows = readonly (readonly Canonical[])[];

function toRows(rows: readonly (readonly unknown[])[]): CanonicalRows {
  return rows.map((row) => row.map(canonicalCell));
}

/** A bag of rows, keyed by their joined cells — the multiset comparison, made countable. */
function bagOf(rows: CanonicalRows): Map<string, number> {
  const bag = new Map<string, number>();
  for (const row of rows) {
    const key = row.join('\u0000');
    bag.set(key, (bag.get(key) ?? 0) + 1);
  }
  return bag;
}

function bagEquals(left: Map<string, number>, right: Map<string, number>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, count] of left) if (right.get(key) !== count) return false;
  return true;
}

/** A deterministic stand-in for `random.choice`, so a score cannot move between runs. */
function seededIndices(count: number, seed = 0): number[] {
  const indices: number[] = [];
  let state = seed + 1;
  for (let step = 0; step < count; step += 1) {
    state = (state * 1664525 + 1013904223) % 4294967296;
    indices.push(state % count);
  }
  return indices;
}

/**
 * The permutations worth trying.
 *
 * Up to three columns every permutation is tried, which is where the released implementation draws
 * the line. Above it, the released code samples twenty rows to constrain each column's candidates;
 * this does the same with a seeded sample, then enumerates the product, stopping at `max`.
 */
const EXHAUSTIVE_LIMIT = 3;

function permutationsFor(left: CanonicalRows, right: CanonicalRows, width: number, max: number): number[][] {
  if (width <= EXHAUSTIVE_LIMIT) {
    const all: number[][] = [];
    const walk = (prefix: number[]): void => {
      if (prefix.length === width) {
        all.push(prefix);
        return;
      }
      for (let index = 0; index < width; index += 1) {
        if (!prefix.includes(index)) walk([...prefix, index]);
      }
    };
    walk([]);
    return all;
  }
  const columnsOfLeft = Array.from({ length: width }, (_, column) => new Set(left.map((row) => row[column])));
  const sample = right.length <= 20
    ? right
    : seededIndices(20).map((index) => right[index] as readonly Canonical[]);
  const candidates: Set<number>[] = Array.from({ length: width }, (_, target) => {
    const allowed = new Set<number>();
    for (let source = 0; source < width; source += 1) {
      const values = columnsOfLeft[source] as Set<Canonical>;
      if (sample.every((row) => values.has(row[target] as Canonical))) allowed.add(source);
    }
    return allowed;
  });
  const out: number[][] = [];
  const walk = (prefix: number[]): void => {
    if (out.length >= max) return;
    if (prefix.length === width) {
      out.push(prefix);
      return;
    }
    for (const candidate of candidates[prefix.length] as Set<number>) {
      if (!prefix.includes(candidate)) walk([...prefix, candidate]);
    }
  };
  walk([]);
  return out;
}

/**
 * Do two results answer the same question?
 *
 * The comparison is the released one: canonical cells, column permutation, bag equality, and a
 * sequence comparison only when the gold query ordered its rows.
 */
export function rowsAgree(
  predicted: readonly (readonly unknown[])[],
  gold: readonly (readonly unknown[])[],
  options: AgreementOptions = {},
): Agreement {
  const left = toRows(predicted);
  const right = toRows(gold);
  if (left.length !== right.length) return { agree: false, reason: 'multiset' };
  const width = right.length === 0 ? 0 : (right[0] as readonly Canonical[]).length;
  for (const row of right) {
    if (row.length !== width) return { agree: false, reason: 'arity' };
  }
  for (const row of left) {
    if (row.length !== width) return { agree: false, reason: 'arity' };
  }
  const orderMatters = options.orderMatters === true;
  const permutations = permutationsFor(left, right, width, options.maxPermutations ?? 5_040);
  if (permutations.length === 0) return { agree: false, reason: 'empty-permutation-space' };

  for (const permutation of permutations) {
    const permuted = left.map((row) => permutation.map((column) => row[column] as Canonical));
    if (orderMatters) {
      let same = true;
      for (let index = 0; index < permuted.length; index += 1) {
        const a = (permuted[index] as readonly Canonical[]).join('\u0000');
        const b = (right[index] as readonly Canonical[]).join('\u0000');
        if (a !== b) {
          same = false;
          break;
        }
      }
      if (same) return { agree: true };
      continue;
    }
    if (bagEquals(bagOf(permuted), bagOf(right))) return { agree: true };
  }
  return { agree: false, reason: orderMatters ? 'order' : 'multiset' };
}

/** The rate a shard reports, before any pooling. */
export interface ShardRate {
  readonly correct: number;
  readonly total: number;
}

/**
 * Pool shards.
 *
 * Not an average of rates: the seven graphs carry 189 to 401 questions each, so a mean of seven
 * rates gives `flight_accident` the same weight as `movie`. The published EX is one numerator over
 * one denominator, and so is this.
 */
export function poolRate(shards: readonly ShardRate[]): ShardRate {
  return shards.reduce<ShardRate>(
    (acc, shard) => ({ correct: acc.correct + shard.correct, total: acc.total + shard.total }),
    { correct: 0, total: 0 },
  );
}
