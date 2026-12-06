/**
 * The deterministic core of DPC (Dual-Paradigm Consistency).
 *
 * DPC selects a SQL candidate not by asking a model which one looks right, but by
 * executing an independent reimplementation of the question's logic (the "second
 * paradigm", e.g. Python/pandas) and keeping the candidate whose result best agrees
 * with that reference. The part that makes the comparison meaningful — turning two
 * result sets into a single agreement score — is pure computation and belongs here,
 * with no model and no provider in the loop. The model-driven half (building the
 * reference program and the minimal distinguishing database) lives in the benchmark
 * arm that calls these functions.
 *
 * Three design decisions are worth naming:
 *
 * 1. Values are normalised before comparison so that the two paradigms, which reach
 *    the same answer through different type systems, are not penalised for spelling:
 *    a SQL `DECIMAL` and a Python `float` both become a four-decimal number; a SQL
 *    `NULL`, a Python `NaN` and the literal string `"null"` all become one symbol.
 *    This is DPC's normalisation step, and it is why `1` and `1.0` are one value.
 * 2. Rows are aligned by optimal bipartite matching rather than by position. SQL
 *    and pandas do not promise row order, so a positional comparison would score a
 *    correct answer as wrong whenever the engine happened to order differently. The
 *    Hungarian algorithm gives the maximum-total-similarity one-to-one pairing in
 *    O(n^3), which is DPC's global optimal matching (BS-F1's "bipartite" half).
 * 3. Types are *not* erased when a result is used as an identity (`canonicalRowKey`):
 *    there, `1`, `"1"` and `true` stay different. The soft `rowSimilarity` used for
 *    alignment deliberately normalises them together, because a cross-paradigm
 *    comparison that treats `1` and `"1"` as different would be measuring the type
 *    systems rather than the answer. Scalars, blobs and null follow the benchmark
 *    judge's identity exactly; for the rare plain object this key is deliberately
 *    *stricter* than the judge (JSON identity, not `String(value)`'s
 *    `[object Object]` collapse), so two distinct objects are never mistaken for one
 *    another while selecting a candidate.
 */

/** A value reduced to a canonical, comparable spelling. */
export type NormalizedCell = string | number | boolean | null;

const FOUR_DP = 4;

/**
 * Reduce one cell to its canonical spelling.
 *
 * Decimal/float convergence: anything that parses as a finite number becomes a
 * number rounded to four decimals, so `1.20`, `1.2` and `1` are one value (DPC's
 * decimal→float normalisation). Absence converging: `null`, `undefined`, `NaN`,
 * and the strings `null`/`NaN` all become a single `null`. Dates become ISO
 * strings so a JS `Date` and an ISO literal agree. Strings are trimmed. Types the
 * comparison must keep apart (`bigint`, bytes) are given explicit prefixes.
 */
export function normalizeCell(value: unknown): NormalizedCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isNaN(value) ? null : round(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return `n:${value.toString()}`;
  if (value instanceof Uint8Array) return `x:${Buffer.from(value).toString('hex')}`;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'object') {
    const withB64 = (value as { $b64?: unknown }).$b64;
    if (typeof withB64 === 'string') return `x:${withB64}`;
    // Unknown objects and arrays are compared by their JSON spelling, which is
    // stable for the insertion-ordered values a JSON result set carries.
    return JSON.stringify(value);
  }
  const text = (value as string).trim();
  if (text === 'null' || text === 'NaN') return null;
  // A numeric string is one value with a number; a word like "12abc" is a string.
  if (text.length > 0) {
    const parsed = Number(text);
    if (Number.isFinite(parsed)) {
      // An integer string beyond 2^53 cannot survive a double round-trip: Number()
      // folds 9007199254740993 into 9007199254740992. Keep such spellings as text
      // so two distinct large results are not scored as a full match. Safe integers
      // and decimals keep the DPC decimal→float convergence.
      if (Number.isInteger(parsed) && !Number.isSafeInteger(parsed)) return text;
      return round(parsed);
    }
  }
  return text;
}

/** Round to four decimals, returning a plain number (so -0 becomes 0). */
function round(value: number): number {
  const rounded = Number(value.toFixed(FOUR_DP));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Stable identity for one cell, tagged by its *original* type.
 *
 * For scalars, blobs and null this mirrors the benchmark judge's `cellKey` and
 * deliberately does NOT use `normalizeCell`: the judge treats `1`, `"1"` and
 * `true` as three different answers, while soft cross-paradigm alignment treats
 * them as one. Conflating the two would make this key disagree with the judge
 * whose results it describes. Plain objects are one deliberate exception: the
 * judge collapses them to `[object Object]`, while here they keep their JSON
 * identity so two different objects never compare equal. This key is a candidate-
 * selection identity, not a reimplementation of the judge, and SQL result cells
 * are scalars in practice, so the stricter object rule costs nothing in the
 * benchmark and removes an avoidable collision.
 */
function canonicalCell(value: unknown): string {
  if (value === null || value === undefined) return '\u0000null';
  if (typeof value === 'bigint') return `n:${value.toString()}`;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'n:NaN';
    return `n:${Object.is(value, -0) ? 0 : value}`;
  }
  if (typeof value === 'boolean') return `b:${String(value)}`;
  if (value instanceof Uint8Array) return `x:${Buffer.from(value).toString('hex')}`;
  if (typeof value === 'object') {
    const withB64 = (value as { $b64?: unknown }).$b64;
    if (typeof withB64 === 'string') return `x:${withB64}`;
    return `j:${JSON.stringify(value)}`;
  }
  return `s:${String(value)}`;
}

/**
 * The identity of a row under the benchmark judge's semantics.
 *
 * `1`, `"1"` and `true` are three values here, and a reordered row with the same
 * cells has the same key. Used only for exact-result questions, never for the soft
 * cross-paradigm alignment, which has different goals (see the header).
 */
export function canonicalRowKey(row: readonly unknown[]): string {
  return row.map(canonicalCell).join('\u0001');
}

/**
 * How similar two rows are, in [0, 1]: the share of aligned columns whose cells
 * agree after normalisation. A column present on one side but not the other is a
 * mismatch, so a narrower row is penalised by the columns it is missing. Two empty
 * rows are fully similar (both say nothing); an empty row against a non-empty one
 * is not.
 */
export function rowSimilarity(left: readonly unknown[], right: readonly unknown[]): number {
  const width = Math.max(left.length, right.length);
  if (width === 0) return 1;
  let matching = 0;
  for (let column = 0; column < width; column += 1) {
    // A column beyond either row's end is *absent*, not an explicit null. Reading it
    // as `undefined` and normalising that to null would make a dropped column match a
    // real NULL cell and hand a false full score to a narrower row. Absence is always
    // a mismatch; only two columns that both exist may agree after normalisation.
    if (column >= left.length || column >= right.length) continue;
    if (normalizeCell(left[column]) === normalizeCell(right[column])) matching += 1;
  }
  return matching / width;
}

/** One row-to-row pairing from the optimal matching. */
export interface RowMatch {
  /** 0-based index into the left (SQL) result. */
  readonly left: number;
  /** 0-based index into the right (Python reference) result. */
  readonly right: number;
  /** The row similarity at this pairing, in [0, 1]. */
  readonly similarity: number;
}

/**
 * Maximum-total-similarity one-to-one matching between two result sets.
 *
 * The Hungarian (Kuhn-Munkres) algorithm on the minimisation matrix `-similarity`,
 * O(n^3) in the larger side. Zeros are dropped: a row paired with no agreement is
 * not a match at all, and reporting it would inflate the F1's numerator with pairs
 * that carry no evidence. Works on rectangular inputs (one side may have fewer
 * rows) and returns `[]` when either side is empty.
 */
export function alignRows(
  left: readonly (readonly unknown[])[],
  right: readonly (readonly unknown[])[],
): RowMatch[] {
  const n = left.length;
  const m = right.length;
  if (n === 0 || m === 0) return [];
  // The algorithm needs n <= m. Keep track of which side was swapped so the
  // returned indices stay in the caller's own coordinate system.
  const swapped = n > m;
  const a = swapped ? right : left;
  const b = swapped ? left : right;
  const rows = a.length;
  const cols = b.length;
  const cost: number[][] = Array.from({ length: rows }, (_, i) =>
    Array.from({ length: cols }, (_, j) => -rowSimilarity(a[i] as readonly unknown[], b[j] as readonly unknown[])),
  );

  const assignment = hungarian(cost);
  const matches: RowMatch[] = [];
  for (let i = 0; i < rows; i += 1) {
    const j = assignment[i];
    if (j === undefined || j < 0) continue;
    const similarity = -cost[i]![j]!;
    if (similarity <= 0) continue;
    matches.push(
      swapped
        ? { left: j, right: i, similarity }
        : { left: i, right: j, similarity },
    );
  }
  return matches;
}

/**
 * Kuhn-Munkres minimum-cost assignment on a rectangular `rows <= cols` matrix.
 *
 * Returns, for each row, the column it was assigned to. The potentials/way-array
 * form is the standard O(n^3) implementation; it is written here (rather than
 * imported from the text2vis evaluator) so the `ai` package keeps its dependency
 * layering — an evaluator is a benchmark tool, not a production dependency.
 */
function hungarian(matrix: readonly (readonly number[])[]): number[] {
  const n = matrix.length;
  const m = matrix[0]!.length;
  const u = Array<number>(n + 1).fill(0);
  const v = Array<number>(m + 1).fill(0);
  const p = Array<number>(m + 1).fill(0);
  const way = Array<number>(m + 1).fill(0);

  for (let i = 1; i <= n; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = Array<number>(m + 1).fill(Infinity);
    const used = Array<boolean>(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j += 1) {
        if (used[j]) continue;
        const current = matrix[i0 - 1]![j - 1]! - u[i0]! - v[j]!;
        if (current < minv[j]!) {
          minv[j] = current;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j += 1) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const result = Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j += 1) {
    if (p[j]! > 0) result[p[j]! - 1] = j - 1;
  }
  return result;
}

/** The bipartite-set F1 between a SQL result and an independent reference result. */
export interface BsF1Result {
  /** Harmonic mean of precision and recall, in [0, 1]. */
  readonly f1: number;
  readonly precision: number;
  readonly recall: number;
  /** Row count of the SQL side (first argument). */
  readonly sqlRows: number;
  /** Row count of the Python reference side (second argument). */
  readonly pythonRows: number;
  /** The one-to-one pairings that carried agreement. */
  readonly matches: readonly RowMatch[];
}

/**
 * Score agreement between a SQL result and a reference result using DPC's BS-F1.
 *
 * The numerator is the total optimal-matching similarity: a pair of identical rows
 * contributes 1, a pair agreeing on half its columns contributes 0.5. Precision
 * divides by the SQL side's row count and recall by the reference's — the two are
 * asymmetric on purpose, so a candidate that returns extra rows is penalised just
 * as one that returns too few. When both sides are empty they agree on an empty
 * answer and the score is 1; when exactly one is empty the score is 0.
 */
export function bsF1(
  sql: readonly (readonly unknown[])[],
  python: readonly (readonly unknown[])[],
): BsF1Result {
  const sqlRows = sql.length;
  const pythonRows = python.length;
  if (sqlRows === 0 && pythonRows === 0) {
    return { f1: 1, precision: 1, recall: 1, sqlRows, pythonRows, matches: [] };
  }
  if (sqlRows === 0 || pythonRows === 0) {
    return { f1: 0, precision: 0, recall: 0, sqlRows, pythonRows, matches: [] };
  }
  const matches = alignRows(sql, python);
  const total = matches.reduce((sum, match) => sum + match.similarity, 0);
  const precision = total / sqlRows;
  const recall = total / pythonRows;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { f1, precision, recall, sqlRows, pythonRows, matches };
}

/** A candidate statement together with the rows it produced. */
export interface DualCandidate {
  readonly sql: string;
  readonly rows: readonly (readonly unknown[])[];
}

/** The ranking produced by `rankCandidates`. */
export interface DualRanking {
  /** 0-based index of the highest-agreement candidate. */
  readonly index: number;
  /** The SQL of the chosen candidate. */
  readonly sql: string;
  /** True once a ranking exists; a total function over a non-empty set. */
  readonly decided: boolean;
  /** Every candidate's BS-F1, in input order. */
  readonly scores: readonly BsF1Result[];
}

/**
 * Select the candidate whose result best agrees with an independent reference.
 *
 * Ties go to the earliest candidate, which makes the function deterministic and
 * reduces to "keep the first" when every candidate disagrees equally. An empty
 * reference is a fact to report (every score is zero) not an error; an empty
 * candidate set is a caller bug and throws.
 */
export function rankCandidates(
  reference: readonly (readonly unknown[])[],
  candidates: readonly DualCandidate[],
): DualRanking {
  if (candidates.length === 0) throw new Error('rankCandidates needs at least one candidate');
  const scores = candidates.map((candidate) => bsF1(candidate.rows, reference));
  let best = 0;
  for (let index = 1; index < scores.length; index += 1) {
    if ((scores[index] as BsF1Result).f1 > (scores[best] as BsF1Result).f1) best = index;
  }
  return { index: best, sql: (candidates[best] as DualCandidate).sql, decided: true, scores };
}
