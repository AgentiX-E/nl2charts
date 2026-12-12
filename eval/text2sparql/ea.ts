/**
 * Execution accuracy, decided by comparing two result sets rather than two queries.
 *
 * ## Why the comparison is the whole measurement
 *
 * A SPARQL benchmark can be scored two ways: string similarity to the gold query, or agreement
 * between what the two queries return. The first rewards a query that is spelled like the
 * annotation and answers something else — in the sixteen-triple fixture this repository already
 * carries, `?film :director ?person` and `?film :starring ?person` are four characters apart and
 * return different people. So the score here is execution agreement, and this module is the
 * definition of "agreement" the whole board rests on.
 *
 * ## The three decisions in it
 *
 * 1. **Rows are compared as a multiset, positionally.** Order is not part of an answer — the gold
 *    queries carry `ORDER BY` on 238 of the 1,034 dev questions, and a correct query that returns
 *    the same films unsorted answered the question. Multiplicity *is* part of it: a query without
 *    `DISTINCT` where the gold has one reports a film twice, which is a different answer.
 * 2. **Columns are compared by position, not by name.** `?t1_name` and `?name` are two spellings of
 *    the same column; the projection order is what a reader sees. Arity is checked first, so a
 *    query that projects two columns where the gold projects one fails rather than truncating.
 * 3. **A number compares by value, and only a number.** The engine hands back lexical forms, so
 *    `COUNT` returning `"3"^^xsd:integer` and a decimal written `"3.0"` are the same answer written
 *    two ways. Canonicalising it is symmetric — both sides pass through the same function before
 *    the sort — and it is bounded on the left: a token with a leading zero (`007`) is an
 *    identifier, not a number, and is left exactly as it was.
 *
 * ## What it refuses to do
 *
 * It does not repair. A query that fails to parse, or a pair whose knowledge graph was not
 * downloaded, is counted in its own bucket and printed with the reason. Folding those into "wrong"
 * would make a missing archive look like a model failure, and folding them into "right" is how a
 * benchmark stops measuring anything.
 */

/** The shape both a gold query and a generated query produce. */
export interface TabularResult {
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
}

/** A cell that binds no value is not the empty string: `OPTIONAL` leaving a column unbound is a fact. */
const UNBOUND = '\u0000unbound';

/** The largest magnitude that survives `Number` and back without losing digits. */
const EXACT_DOUBLE_LIMIT = Number.MAX_SAFE_INTEGER;

/**
 * A decimal/integer token with no leading zero, which is what a numeric literal looks like.
 *
 * `0.5` and `.5` both pass; `007` does not, because a leading zero is how a code is written and an
 * identifier that happens to parse as a number must not be compared as one.
 */
const NUMERIC_TOKEN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function cell(value: unknown): string {
  if (value === undefined || value === null) return UNBOUND;
  if (typeof value === 'string') return canonical(value);
  if (typeof value === 'number' || typeof value === 'boolean') return canonical(String(value));
  return JSON.stringify(value);
}

/**
 * The form a cell is compared in: unchanged, unless it is a number that has another spelling.
 *
 * `3.0` → `3`, `1e3` → `1000`, `-0` → `0`. Everything else — `007`, `'Kaloyan'`, an IRI, an
 * unbound marker — passes through byte for byte, which is what makes this a value rule rather than
 * a fuzzy match.
 */
export function canonical(value: string): string {
  if (!NUMERIC_TOKEN.test(value)) return value;
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > EXACT_DOUBLE_LIMIT) return value;
  return Object.is(number, -0) ? '0' : String(number);
}

/**
 * Whether two cells are the same answer.
 *
 * Both sides are canonicalised before comparison, so this is the same rule the multiset sort uses;
 * a separate "numeric-equal" branch here would be a second definition, and two definitions of
 * agreement is one too many for a score whose every point is quoted.
 */
export function cellsAgree(left: string, right: string): boolean {
  return canonical(left) === canonical(right);
}

/** A result set as positional tuples, in the order the caller's columns name them. */
export function tuplesOf(result: TabularResult): string[][] {
  return result.rows.map((row) => result.columns.map((column) => cell(row[column])));
}

/** The sortable key of one tuple. `\u0001` cannot occur inside a lexical form the engine returns. */
export function keyOf(tuple: readonly string[]): string {
  return tuple.join('\u0001');
}

/**
 * Why two result sets are not the same answer, named so a bucket can be counted.
 *
 * `sameResult` is a yes/no, and a board that only says no cannot say what to fix: "the answer
 * returned nothing" and "the answer returned the right films twice" are the same no and different
 * mechanisms. The split is derived from the same comparison rather than from a second one — a
 * diagnosis that decided equality its own way would eventually disagree with the score, and a bucket
 * table that disagrees with the number it explains is worse than no table.
 */
export type Disagreement =
  | { readonly kind: 'equal' }
  /**
   * The same rows read through a different number of columns.
   *
   * `SELECT ?name (COUNT(*) AS ?n)` and `SELECT ?name` return one table with a column too many, and
   * the board's arity check has no way to tell that from an answer about different rows. This is the
   * prior question: is the gold's table *inside* the answer's, column for column, with the same rows?
   *
   * It is decided by matching columns on their multiset of values and then comparing the joined rows,
   * so it cannot be satisfied by an answer that merely has the right number of columns. `left` and
   * `right` are the two widths and `extra` the difference, in the caller's own order — the bucket is
   * named after the mechanism, and which side is wider is a fact the caller reads off.
   *
   * Like `reordered`, this is diagnosed and not forgiven: the published rows this board is quoted
   * against compare positionally and by arity. What it buys is the size of the gap between "the model
   * answered something else" and "the model answered the same thing with a column the question never
   * asked for" — 41 of the 70 answers in `columns-differ`.
   */
  | {
    readonly kind: 'projection';
    readonly left: number;
    readonly right: number;
    readonly extra: number;
    /** Which side carries the columns the other does not, which decides whose fix it is. */
    readonly wider: 'left' | 'right';
    /** The wider side's columns that the narrower side has no counterpart for, by name. */
    readonly columns: readonly string[];
  }
  | { readonly kind: 'arity'; readonly left: number; readonly right: number }
  | { readonly kind: 'row-count'; readonly left: number; readonly right: number }
  /**
   * The two agree once duplicates are dropped: a `DISTINCT` the answer has and the gold does not, or
   * the other way round.
   *
   * Both counts are reported, not one. The first version reported the left side's, which is the gold
   * when this is called from the scorer and the answer when it is called from the dissection — a
   * field whose meaning depends on the caller is how a report ends up saying an answer multiplied
   * rows when it collapsed them. `distinct` is the count both sides share.
   */
  | { readonly kind: 'duplicates'; readonly left: number; readonly right: number; readonly distinct: number }
  /**
   * The same rows, in a projection written in a different order.
   *
   * `SELECT (MAX(?weight) AS ?m) ?type` and `SELECT ?type (MAX(?weight) AS ?m)` return one answer
   * with two spellings, and the gold is generated from SQL, so its order is the SQL `SELECT`'s:
   * aggregate first, grouping key last. A model writing the group key first has answered the
   * question and is scored wrong by a positional comparison.
   *
   * This is reported and not forgiven: `sameResult` stays positional, because the published rows
   * this board is ranked against are positional and a scorer that quietly reorders columns would be
   * measuring a different benchmark than the one it quotes. What the bucket buys is the size of the
   * gap — 41 of the 150 answers in `columns-differ` and `values-differ` are this, and a prompt rule
   * that follows the question's own order can take them without touching the comparison.
   */
  | { readonly kind: 'reordered'; readonly columns: number; readonly order: readonly number[] }
  /** Different rows altogether: `shared` of the answer's distinct tuples also occur in the gold. */
  | { readonly kind: 'values'; readonly shared: number; readonly left: number; readonly right: number };

const ORDER = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The largest projection whose permutations are tried. 5! = 120, and past five columns a different
 * order is a different plan rather than a different spelling of the same answer.
 */
const REORDER_LIMIT = 5;

/** Every permutation of `count` positions, memoised: a board asks this of every unequal pair. */
const PERMUTATIONS = new Map<number, readonly (readonly number[])[]>();

function permutationsOf(count: number): readonly (readonly number[])[] {
  const cached = PERMUTATIONS.get(count);
  if (cached !== undefined) return cached;
  const build = (size: number): number[][] => {
    if (size === 0) return [[]];
    const out: number[][] = [];
    for (const rest of build(size - 1)) {
      for (let at = 0; at <= rest.length; at += 1) {
        const next = [...rest];
        next.splice(at, 0, size - 1);
        out.push(next);
      }
    }
    return out;
  };
  const built = build(count);
  PERMUTATIONS.set(count, built);
  return built;
}

/**
 * The largest projection whose column-subset match is attempted.
 *
 * 6! = 720 candidate mappings, and a gold projection wider than six columns is a `SELECT *` whose
 * width is the schema's, not the question's — the projection question does not apply to it.
 */
const PROJECTION_LIMIT = 6;

/** The multiset of one column's values, as a string that two columns can be compared by. */
function columnSignatures(tuples: readonly (readonly string[])[], width: number): string[] {
  const out: string[] = [];
  for (let column = 0; column < width; column += 1) {
    const values: string[] = [];
    for (const tuple of tuples) values.push(tuple[column] as string);
    out.push(values.sort(ORDER).join('\u0001'));
  }
  return out;
}

/**
 * Whether the narrower side's columns occur in the wider side's, with the same rows.
 *
 * Rows must already be the same height: two tables of different heights answer different questions,
 * and a subset relation between their columns would say nothing about that. Columns are paired only
 * when their value multisets are equal — a necessary condition for the join to reproduce a table,
 * and the reason this runs in milliseconds rather than in `12!`.
 */
function projectionMatch(
  left: TabularResult,
  right: TabularResult,
): {
  readonly kind: 'projection';
  readonly left: number;
  readonly right: number;
  readonly extra: number;
  readonly wider: 'left' | 'right';
  readonly columns: readonly string[];
} | undefined {
  const leftWidth = left.columns.length;
  const rightWidth = right.columns.length;
  // `diagnose` calls this only when the widths differ; the row count is the first thing that can
  // still rule it out, and a subset of columns says nothing about a table of another height.
  if (left.rows.length !== right.rows.length) return undefined;
  const narrow = leftWidth < rightWidth ? left : right;
  const wide = leftWidth < rightWidth ? right : left;
  const narrowWidth = narrow.columns.length;
  if (narrowWidth === 0 || narrowWidth > PROJECTION_LIMIT) return undefined;
  const narrowTuples = tuplesOf(narrow);
  const wideTuples = tuplesOf(wide);
  const wideSignatures = columnSignatures(wideTuples, wide.columns.length);
  const options = columnSignatures(narrowTuples, narrowWidth).map((signature) =>
    wideSignatures.flatMap((other, at) => (other === signature ? [at] : [])));
  // A column of the narrow side that no column of the wide side can stand for means the tables are
  // about different things, and no permutation will recover it.
  if (options.some((list) => list.length === 0)) return undefined;
  const wanted = narrowTuples.map(keyOf).sort(ORDER).join('\u0002');
  const chosen: number[] = [];
  const used = new Set<number>();
  const found = (at: number): boolean => {
    if (at === narrowWidth) {
      const projected = wideTuples
        .map((tuple) => chosen.map((column) => tuple[column] as string).join('\u0001'))
        .sort(ORDER)
        .join('\u0002');
      return projected === wanted;
    }
    for (const column of options[at] as number[]) {
      if (used.has(column)) continue;
      used.add(column);
      chosen.push(column);
      if (found(at + 1)) return true;
      chosen.pop();
      used.delete(column);
    }
    return false;
  };
  if (!found(0)) return undefined;
  // Which side is wider, and by which columns, is the difference between two opposite fixes. The
  // names come from the wider table, so a caller can ask what the query did with a column it need
  // not have shown; the count alone answers "how wide" and not "what is the wide column for".
  return {
    kind: 'projection',
    left: leftWidth,
    right: rightWidth,
    extra: Math.abs(leftWidth - rightWidth),
    wider: leftWidth > rightWidth ? 'left' : 'right',
    columns: wide.columns.filter((_, at) => !chosen.includes(at)),
  };
}

/**
 * The reason two result sets disagree, or `equal`.
 *
 * Arity, then row count, then the sorted multiset of canonicalised tuples — the same order
 * `sameResult` used before this function existed, which is why the diagnosis cannot drift from the
 * score: `sameResult` is now defined as `diagnose(...).kind === 'equal'`.
 */
export function diagnose(left: TabularResult, right: TabularResult): Disagreement {
  if (left.columns.length !== right.columns.length) {
    // Before `arity`, because "the answer is the gold's table plus a column" and "the answer is about
    // different rows" are the same failure to a positional comparison and different mechanisms to a
    // reader deciding what to fix.
    return projectionMatch(left, right) ?? { kind: 'arity', left: left.columns.length, right: right.columns.length };
  }
  const a = tuplesOf(left).map(keyOf).sort(ORDER);
  const b = tuplesOf(right).map(keyOf).sort(ORDER);
  // The length is part of "the same multiset", and it has to be compared here rather than in a
  // separate branch above: a positional loop that stops at the shorter side calls `['a']` and
  // `['a','a']` equal, which is the `DISTINCT` strictness this benchmark's every point rests on.
  let same = a.length === b.length;
  for (let index = 0; same && index < a.length; index += 1) {
    if (a[index] !== b[index]) same = false;
  }
  if (same) return { kind: 'equal' };
  // The same multiset of tuples, read through a different order of the answer's columns. Tried
  // before the duplicate and row-count branches because those are diagnoses of *content*, and a
  // projection written in another order has the content right. The identity permutation cannot
  // match here — it is the comparison that just returned `equal` — so a hit is a real reordering.
  if (left.columns.length > 1 && left.columns.length <= REORDER_LIMIT) {
    const wanted = a.join('\u0002');
    for (const order of permutationsOf(left.columns.length)) {
      const candidate = b
        .map((key) => {
          const cells = key.split('\u0001');
          return order.map((at) => cells[at]).join('\u0001');
        })
        .sort(ORDER)
        .join('\u0002');
      if (candidate === wanted) return { kind: 'reordered', columns: left.columns.length, order };
    }
  }
  // Before the row count, because the duplicate case is *defined* by the counts differing: two
  // multisets of the same size with the same support are the same multiset, so a check placed after
  // the row-count branch could only ever be reached on inputs that already returned above. Found by
  // the test that expected `duplicates` for a `UNION` answer and got `row-count`.
  const setA = new Set(a);
  const setB = new Set(b);
  let shared = 0;
  for (const key of setA) if (setB.has(key)) shared += 1;
  if (setA.size === setB.size && shared === setA.size) {
    return { kind: 'duplicates', left: left.rows.length, right: right.rows.length, distinct: setA.size };
  }
  if (left.rows.length !== right.rows.length) {
    return { kind: 'row-count', left: left.rows.length, right: right.rows.length };
  }
  return { kind: 'values', shared, left: setA.size, right: setB.size };
}

/**
 * Whether two result sets are the same answer.
 *
 * Arity, then row count, then the sorted multiset of canonicalised tuples. The sort is what makes
 * the comparison order-free without making it set-like: duplicate rows stay duplicated and shift
 * the multiset, which is exactly the `DISTINCT` strictness the corpus intends.
 */
export function sameResult(left: TabularResult, right: TabularResult): boolean {
  return diagnose(left, right).kind === 'equal';
}

/** How one pair was decided, with the reason kept for the bucket it landed in. */
export type Verdict =
  | { readonly kind: 'correct' }
  | { readonly kind: 'wrong'; readonly why: string }
  | { readonly kind: 'unread'; readonly why: string };

/** The fields a score needs, so this module does not depend on the corpus loader. */
export interface PairIdentity {
  readonly kg: string;
  readonly question: string;
  readonly index: number;
}

/** One scored pair. */
export interface Scored {
  readonly pair: PairIdentity;
  readonly verdict: Verdict;
}

/** The tallies a reading reports. */
export interface Tally {
  readonly correct: number;
  readonly wrong: number;
  readonly unread: number;
  readonly total: number;
}

export function tallyOf(scored: readonly Scored[]): Tally {
  let correct = 0;
  let wrong = 0;
  let unread = 0;
  for (const item of scored) {
    if (item.verdict.kind === 'correct') correct += 1;
    else if (item.verdict.kind === 'wrong') wrong += 1;
    else unread += 1;
  }
  return { correct, wrong, unread, total: scored.length };
}

/** Execution accuracy as a fraction of the pairs that were asked, not of the pairs that ran. */
export function accuracyOf(tally: Tally): number {
  return tally.total === 0 ? 0 : tally.correct / tally.total;
}

/**
 * The line a reading prints.
 *
 * The denominator is stated twice on purpose — over all pairs, and over the pairs that could be
 * read — because those are two different numbers and the gap between them is the cost of a missing
 * archive. A single percentage would let that gap be invisible.
 */
export function formatTally(name: string, tally: Tally): string {
  const read = tally.total - tally.unread;
  const overAll = `${(accuracyOf(tally) * 100).toFixed(2)}% of ${String(tally.total)}`;
  const overRead = read === 0
    ? 'none of them read'
    : `${((tally.correct / read) * 100).toFixed(2)}% of the ${String(read)} read`;
  return `${name}: ${String(tally.correct)} EA, ${overAll} (${overRead}); ${String(tally.wrong)} wrong, ${String(tally.unread)} unread`;
}
