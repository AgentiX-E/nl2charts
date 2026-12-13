/**
 * What a column is doing in the query that projected it.
 *
 * The projection bucket says an answer is the gold's table with a column one side does not have.
 * That is enough to know the two sides disagree about width and not enough to know *why*: the same
 * extra column can be an aggregate the query had to compute in order to filter on it, a key it had
 * to bind in order to sort by it, or a plain column it added to the answer for no reason. The three
 * have different fixes and, more importantly, different populations — round 343 measured that the
 * habit behind the first one is also behind 271 of the 630 *correct* answers, which is why the
 * distinction is computed here rather than described in a document.
 *
 * ## Why this reads the query text rather than the result
 *
 * The result set has column names and values and no idea which of them the query needed. The fact
 * being asked for is a fact about the statement: "this variable is bound by an `AS`" and "this
 * variable is mentioned outside the projection" are both visible in the text and nowhere else.
 *
 * ## What "outside the projection" means, exactly
 *
 * Everything but the SELECT clause: the group pattern, `ORDER BY`, `HAVING`, `FILTER`, and the
 * prefix header. A variable that appears there was bound for a reason the answer did not invent.
 */
export type ColumnRole =
  /** The wider table's column is a computed expression: `(COUNT(*) AS ?count)`. */
  | 'derived'
  /** The wider table's column is a variable the query also uses outside its projection. */
  | 'key'
  /** The wider table's column appears nowhere but the projection. */
  | 'bare';

/**
 * The query with everything that is not syntax blanked out, so a scan cannot read a value as a name.
 *
 * Literals, IRIs, comments and the prefix header are replaced by spaces rather than deleted, so an
 * offset into this string is the same offset in the original. `\#` is not a comment: it is how a `#`
 * inside a prefixed name's local part is written, and the prompt's own escape rule exists because
 * an unescaped one turns the rest of the line into a comment.
 */
function syntaxOf(query: string): string {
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

/** The span of a query's SELECT clause: `[from, to)`, or `undefined` when there is no SELECT. */
function selectSpan(query: string): { readonly from: number; readonly to: number } | undefined {
  const syntax = syntaxOf(query);
  const select = /\bselect\b/iu.exec(syntax);
  if (select === null) return undefined;
  let index = select.index + select[0].length;
  let depth = 0;
  while (index < syntax.length) {
    const char = syntax[index] as string;
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    } else if (depth === 0) {
      if (char === '{') break;
      // Case-insensitive: `WHERE` is the spelling every generated query uses, and a check for the
      // lower-case word alone was a branch this test found by never reaching it.
      if (syntax.slice(index, index + 5).toLowerCase() === 'where') break;
    }
    index += 1;
  }
  return { from: select.index + select[0].length, to: index };
}

/**
 * The variables a query binds to a computed expression in its projection.
 *
 * `(COUNT(*) AS ?count)` and `(MIN(?a) AS ?x)` are the two shapes this archive writes, and a
 * subquery's own aliases are outside the outer clause and therefore not counted here: the question
 * "did this answer compute a column and then show it" is about the projection the reader sees.
 */
export function aliasesInSelect(query: string): ReadonlySet<string> {
  const span = selectSpan(query);
  if (span === undefined) return new Set();
  const clause = query.slice(span.from, span.to);
  const found = new Set<string>();
  // No parenthesis matching: the clause stops at the group pattern, so it cannot hold a subquery,
  // and every `AS ?v` in it is therefore an alias of this projection. Matching brackets here was the
  // first version and it read `(COUNT(*) AS ?count)` as one group whose `AS` was *after* the close,
  // which found nothing in all 29 answers it was written for.
  for (const match of clause.matchAll(/\bas\s*[?$](\w+)/giu)) found.add((match[1] as string).toLowerCase());
  return found;
}

/**
 * The offset of the `}` that closes the group pattern, or `-1` when the query has none.
 *
 * Not `lastIndexOf('}')`: a query may end in a second brace group of its own —
 * `... WHERE { ?s :p ?o } VALUES ?name { "Alice" }` is legal — and the last closing brace then belongs
 * to that block, which makes the tail empty and reads every modifier as absent. The failure is silent
 * and it points the wrong way: a column consumed after the pattern is then counted as a bare column,
 * so an answer that sorts by a helper is read as one that shows a helper for nothing. Counting depth
 * finds the first brace that closes the pattern, which is where the modifiers begin.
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
 * Which clause bound a variable that the projection then showed. `other` is the tail read before any
 * clause keyword: `LIMIT 10` carries no variables, so this is rare but not impossible.
 */
export type Modifier = 'order' | 'group' | 'filter' | 'other';

/**
 * The variables a query consumes *after* its group pattern, with the clause each one appeared in.
 *
 * One function answers both questions the two readings ask — "is this column a modifier at all"
 * (`modifierVariables`) and "what was it a modifier *for*" — because two readers that each parse the
 * tail could disagree, and the disagreement would be invisible: a column counted as auxiliary by one
 * and not by the other changes a score without changing a query.
 *
 * The keyword pass is what makes `GROUP BY ?x HAVING (COUNT(*) > 2)` attribute `?x` to the grouping
 * and the count to the filter. Splitting on the keywords first would be simpler and would lose the
 * order in which the clauses appear.
 */
export function modifierClauses(query: string): Map<string, Set<Modifier>> {
  const found = new Map<string, Set<Modifier>>();
  const syntax = syntaxOf(query);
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

/**
 * The variables a query consumes *after* its group pattern: `GROUP BY`, `HAVING`, `ORDER BY`.
 *
 * Deliberately not "every variable outside the projection": every projected variable is bound inside
 * the pattern, so that reading would call all 29 extra columns keys. A column is a key when the query
 * needed its *value* to order or filter — which in SPARQL is written after the closing brace.
 */
export function modifierVariables(query: string): ReadonlySet<string> {
  return new Set(modifierClauses(query).keys());
}

/**
 * The variables a query mentions anywhere *except* its projection.
 *
 * `modifierVariables` answers "did the query need this value after the pattern", which is where an
 * auxiliary column is written. This answers the wider question — "is this variable in the statement
 * at all" — and the gap between the two is where a join lives: a column the answer computed from a
 * `FILTER` inside the pattern, or brought in from a second triple path, is mentioned outside the
 * SELECT and is not a modifier. Reading the two together is what lets a reading say *why* it stopped
 * at a column instead of calling it unexplained.
 */
export function variablesOutsideSelect(query: string): ReadonlySet<string> {
  const syntax = syntaxOf(query);
  const span = selectSpan(query);
  const outside = span === undefined ? syntax : syntax.slice(0, span.from) + syntax.slice(span.to);
  const found = new Set<string>();
  for (const match of outside.matchAll(/[?$](\w+)/gu)) found.add((match[1] as string).toLowerCase());
  return found;
}

/**
 * What one column of the wider table is doing in the query that produced it.
 *
 * `derived` wins over `key`: a count that is both computed and then compared is still a column the
 * answer chose to display, and the fix for it is to stop displaying it, not to stop computing it.
 */
export function roleOfColumn(column: string, query: string): ColumnRole {
  const name = column.toLowerCase();
  if (aliasesInSelect(query).has(name)) return 'derived';
  if (modifierVariables(query).has(name)) return 'key';
  return 'bare';
}
