/**
 * A second reading of the same answer: what two SPARQL results look like when a column that exists
 * to order, group or filter is left out.
 *
 * ## Why a comparison like this belongs in a kit, and not in a scorer
 *
 * A leaderboard compares arity first. One column more is "wrong" before a single value is looked
 * at, and that is the right rule for a leaderboard: it is the rule the published number was computed
 * under, and changing it would make every reference row on the same page incomparable. So this is
 * **not** a replacement for `sameResult` and nothing here changes a score by default. It is the
 * other reading — the one a caller reaches for when their gold answer projects a helper column and
 * the system under test does not, or the reverse, and they want to know whether the two answers say
 * the same thing.
 *
 * The reference number for that reading lives beside the board, not on it: over the 944 answers of
 * the shipped SPARQL arm the board counts 624 equal and this rule counts 639, with 0 pairs moved
 * from right to wrong. Both numbers are computed from one file by one function, and the guide
 * (`docs/guide/71-the-second-reading-of-an-answer.md`) is where the reasoning is written down.
 *
 * ## The rule, exactly
 *
 * A column is shed from a pair when **both** of these hold:
 *
 * 1. **Exactly one side projects it.** A column both sides project is part of the answer the two
 *    agreed to give, whatever it is used for afterwards; dropping it would be dropping agreement.
 * 2. **The side that projects it binds it in a modifier** — `ORDER BY`, `GROUP BY`, `HAVING`.
 *    That is the observable form of "the column is there for the query, not for the reader": the
 *    value had to exist to sort, group or filter, and the projection then showed it.
 *
 * Then the two tables are compared on what is left, by whatever equality the caller passes in. The
 * comparison is a parameter because *which* cells are equal is a property of the engine's value
 * model, not of this rule: `1` against `1.0` is equal in SPARQL and unequal as JSON, and a caller
 * scoring their own answers must be able to say which one they mean.
 *
 * ## Why the pair is returned untouched when the two sides are the same width
 *
 * Equal width means there are no extra columns to explain. Dropping a column by name from two tables
 * that are compared by position is how a name mismatch (`?t1_name` against `?name`, which the board
 * ignores) turns into a shed on both sides and two empty tables that compare equal — a pair moved
 * from wrong to right by an accident of naming. So the guard is not an optimisation: it is what
 * makes the reading unable to flatter the system under test.
 *
 * Only the wider side sheds, for the same reason from the other direction: a column is removed to
 * explain a width difference, so a side that is not wider has nothing to explain.
 *
 * Together the two make "a pair the board counts as right can never be counted wrong here" a
 * property of the code rather than a property of the corpus: equal width is returned unchanged.
 */
import { sameResult } from './bench.js';
import type { ResultSet } from './bench.js';

/**
 * Which clause bound a variable that the projection then showed. `other` is the tail read before any
 * clause keyword: `LIMIT 10` carries no variables, so this is rare but not impossible.
 */
export type Modifier = 'order' | 'group' | 'filter' | 'other';

/**
 * The query with everything that is not syntax blanked out, so a scan cannot read a value as a name.
 *
 * Literals, IRIs, comments and the prefix header are replaced by spaces rather than deleted, so an
 * offset into this string is the same offset in the original. `\#` is not a comment: it is how a `#`
 * inside a prefixed name's local part is written, and the prompt's own escape rule exists because an
 * unescaped one turns the rest of the line into a comment.
 */
export function sparqlSyntaxOf(query: string): string {
  const out: string[] = [];
  let index = 0;
  let quote: string | undefined;
  while (index < query.length) {
    const char = query[index] as string;
    if (quote !== undefined) {
      out.push(' ');
      if (char === '\\') {
        out.push(' ');
        index += 2;
        continue;
      }
      if (char === quote) quote = undefined;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out.push(' ');
      index += 1;
      continue;
    }
    if (char === '<') {
      const close = query.indexOf('>', index);
      if (close !== -1) {
        out.push(' '.repeat(close - index + 1));
        index = close + 1;
        continue;
      }
    }
    if (char === '#' && query[index - 1] !== '\\') {
      const end = query.indexOf('\n', index);
      const stop = end === -1 ? query.length : end;
      out.push(' '.repeat(stop - index));
      index = stop;
      continue;
    }
    out.push(char);
    index += 1;
  }
  return out.join('');
}

/**
 * The offset of the `}` that closes the group pattern, or `-1` when the query has none.
 *
 * Not `lastIndexOf('}')`: a query may end in a second brace group of its own —
 * `... WHERE { ?s :p ?o } VALUES ?name { "Alice" }` is legal — and the last closing brace then
 * belongs to that block, which makes the tail empty and reads every modifier as absent. The failure
 * is silent and it points the wrong way: a column consumed after the pattern is then counted as a
 * bare column, so an answer that sorts by a helper is read as one that shows a helper for nothing.
 * Counting depth finds the first brace that closes the pattern, which is where the modifiers begin.
 */
export function closeOfPattern(syntax: string): number {
  let depth = 0;
  let opened = false;
  for (let index = 0; index < syntax.length; index += 1) {
    const char = syntax[index];
    if (char === '{') {
      depth += 1;
      opened = true;
    } else if (char === '}') {
      depth -= 1;
      if (opened && depth === 0) return index;
    }
  }
  return -1;
}

/**
 * The variables a query consumes *after* its group pattern, with the clause each one appeared in.
 *
 * One function answers both questions a reader asks — "is this column a modifier at all" and "what
 * was it a modifier *for*" — because two readers that each parse the tail could disagree, and the
 * disagreement would be invisible: a column counted as auxiliary by one and not by the other changes
 * a score without changing a query.
 *
 * The keyword pass is what makes `GROUP BY ?x HAVING (COUNT(*) > 2)` attribute `?x` to the grouping
 * and the count to the filter. Splitting on the keywords first would be simpler and would lose the
 * order in which the clauses appear.
 */
export function modifierClauses(query: string): Map<string, Set<Modifier>> {
  const found = new Map<string, Set<Modifier>>();
  const syntax = sparqlSyntaxOf(query);
  const close = closeOfPattern(syntax);
  if (close === -1) return found;
  const tail = syntax.slice(close + 1);
  const keyword = /\b(order\s+by|group\s+by|having|limit|offset|values)\b/giu;
  let current: Modifier = 'other';
  let cursor = 0;
  const attribute = (text: string, clause: Modifier): void => {
    for (const match of text.matchAll(/[?$](\w+)/gu)) {
      const name = (match[1] as string).toLowerCase();
      const set = found.get(name) ?? new Set<Modifier>();
      set.add(clause);
      found.set(name, set);
    }
  };
  for (const match of tail.matchAll(keyword)) {
    attribute(tail.slice(cursor, match.index), current);
    const word = (match[1] as string).toLowerCase().replace(/\s+/gu, ' ');
    current = word === 'order by' ? 'order' : word === 'group by' ? 'group' : word === 'having' ? 'filter' : 'other';
    cursor = match.index + match[0].length;
  }
  attribute(tail.slice(cursor), current);
  return found;
}

/** The variables a query consumes after its group pattern: `GROUP BY`, `HAVING`, `ORDER BY`. */
export function modifierVariables(query: string): ReadonlySet<string> {
  return new Set(modifierClauses(query).keys());
}

/**
 * The columns of one result that its own query bound only in order to order, group or filter by.
 *
 * Case-insensitive on both sides: the engine reports `?count` as `count`, and a query is free to
 * spell the same variable `?Count` in one clause and `?count` in another.
 */
export function auxiliaryOf(query: string, columns: readonly string[]): Set<string> {
  return new Set(auxiliaryBindings(query, columns).keys());
}

/**
 * The same columns, each with the clauses that bound it.
 *
 * One pass over `modifierClauses` answers both questions the shedding rule asks — *is* this column
 * auxiliary and *what* was it auxiliary for — so the attribution cannot disagree with the selection.
 * Written as a map rather than a set because the reader needs the second answer too, and asking the
 * query twice for it is how two readings of the same tail start disagreeing.
 */
export function auxiliaryBindings(query: string, columns: readonly string[]): Map<string, readonly Modifier[]> {
  const present = new Set(columns.map((column) => column.toLowerCase()));
  const found = new Map<string, readonly Modifier[]>();
  for (const [name, clauses] of modifierClauses(query)) {
    if (present.has(name)) found.set(name, [...clauses].sort());
  }
  return found;
}

/** One column this reading removes, and the evidence for removing it. */
export interface Shed {
  readonly column: string;
  readonly side: 'model' | 'gold';
  readonly clauses: readonly Modifier[];
}

/**
 * The columns to shed from one side, given what the other side projects.
 *
 * `theirs` is the other side's column list. A name that appears there is never shed: it is a column
 * the two answers both chose to show, and the fact that one of them also sorts by it says nothing
 * about whether it belongs in the answer.
 */
export function shedFrom(
  side: 'model' | 'gold',
  result: ResultSet,
  query: string,
  theirs: readonly string[],
): Shed[] {
  const bindings = auxiliaryBindings(query, result.columns);
  const other = new Set(theirs.map((column) => column.toLowerCase()));
  const shed: Shed[] = [];
  for (const column of result.columns) {
    const clauses = bindings.get(column.toLowerCase());
    // A column the query bound nowhere outside the projection has nothing to explain, and a column
    // both sides show is an agreement rather than a difference. Both are skips, not sheds.
    if (clauses === undefined || other.has(column.toLowerCase())) continue;
    shed.push({ column, side, clauses });
  }
  return shed;
}

/** A result with the named columns removed, in place order, with every row rebuilt to match. */
export function project(result: ResultSet, drop: readonly string[]): ResultSet {
  const gone = new Set(drop.map((column) => column.toLowerCase()));
  const columns = result.columns.filter((column) => !gone.has(column.toLowerCase()));
  return {
    columns,
    rows: result.rows.map((row) => {
      const kept: Record<string, unknown> = {};
      for (const column of columns) kept[column] = row[column];
      return kept;
    }),
  };
}

/** What one pair looks like under both readings. */
export interface AuxiliaryVerdict {
  /** The board's verdict: the two tables, as they came out of the engine. */
  readonly strict: boolean;
  /** This reading's verdict: the two tables with the explained extra columns left out. */
  readonly loose: boolean;
  readonly shed: readonly Shed[];
}

/** How two tables are compared, once the columns are chosen. The engine's value model decides this. */
export type TablesEqual = (left: ResultSet, right: ResultSet) => boolean;

/**
 * One pair, both ways.
 *
 * Two conditions guard the rule and both are about *not* touching what the board already decided:
 *
 * - `strict` is computed first, and a pair whose two sides are the same width is returned untouched.
 * - Only the wider side sheds.
 *
 * `equals` defaults to this kit's `sameResult`, which is the shape-preserving comparison a SQL result
 * needs. A caller whose values come from a SPARQL engine should pass its own — the same one they
 * score with — so that `strict` here equals the number they publish. Passing the scorer's own
 * comparison is what makes this reading a second view of one answer rather than a second scorer.
 */
export function compareIgnoringAuxiliary(
  gold: ResultSet,
  goldQuery: string,
  model: ResultSet,
  modelQuery: string,
  equals: TablesEqual = sameResult,
): AuxiliaryVerdict {
  const strict = equals(gold, model);
  if (gold.columns.length === model.columns.length) return { strict, loose: strict, shed: [] };
  const goldWider = gold.columns.length > model.columns.length;
  const shed = goldWider
    ? shedFrom('gold', gold, goldQuery, model.columns)
    : shedFrom('model', model, modelQuery, gold.columns);
  if (shed.length === 0) return { strict, loose: strict, shed };
  const loose = equals(
    goldWider ? project(gold, shed.map((each) => each.column)) : gold,
    goldWider ? model : project(model, shed.map((each) => each.column)),
  );
  return { strict, loose, shed };
}
