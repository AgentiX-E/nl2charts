/**
 * The grouping clause SPARQL requires: added where a statement aggregates without it.
 *
 * `SELECT ?country (COUNT(?singer) AS ?count) WHERE { ?singer :country ?country }` is not a query.
 * SPARQL 1.1 says a query whose projection aggregates must group by every plain projected variable,
 * and a store that reads the specification refuses the string rather than guessing a grouping. The
 * sentence the engine returns names the clause it wanted.
 *
 * This file adds that clause, and nothing else. It is a rewrite of the statement rather than a turn
 * with the model, for three reasons, in the order they matter:
 *
 * 1. **There is nothing to decide.** The grouping is the plain variables the query already projects.
 *    A model asked to rewrite the statement would be asked to apply a rule it was already given —
 *    at the price of a prompt — and would sometimes do something else instead.
 * 2. **It cannot make a statement worse.** A statement that aggregates without grouping cannot run,
 *    so the rewrite's only reachable outcomes are a statement that runs and a statement the engine
 *    refuses again. That is also why it is applied unconditionally rather than behind an arm: there
 *    is no configuration in which the ungrouped text is the text a caller wanted.
 * 3. **It is measured.** Of the 487 wrong answers round 334's Spider4SPARQL arm gave, 135 had this
 *    exact shape; adding this clause made all 135 runnable and 46 of them returned the gold's rows,
 *    4.45 points on 1,034 questions for no tokens at all. The same function, called from the
 *    benchmark's repair pass, is what moved the shipped reading from 481 to 556.
 *
 * ## What it deliberately does not touch
 *
 * Four shapes are left alone, and each one is a different reason rather than a different bug:
 *
 * - **No aggregate** — `SELECT ?s WHERE { ?s :p ?o }` with no `GROUP BY` is legal; an unbound
 *   variable there is a different mistake, and grouping would answer a question nobody asked.
 * - **Already grouped** — the statement is the model's own answer to the rule, and re-deciding it
 *   would be this file substituting its judgment for a `HAVING` it did not read.
 * - **No plain variable to group by** — `SELECT (COUNT(*) AS ?n) WHERE { … }` is legal without a
 *   clause, and adding an empty `GROUP BY` would be a syntax error invented here.
 * - **A projection this scan cannot read** — `SELECT *` with an aggregate, or a `?var(` that is not
 *   a variable. Half a grouping is a statement that returns rows the original never returned.
 *
 * ## Why the clause goes where it goes
 *
 * After the top-level group pattern and before any solution modifier: `… } GROUP BY ?c ORDER BY ?c`
 * is a query, `… } ORDER BY ?c GROUP BY ?c` is not. The position is found by matching braces on a
 * copy of the statement whose literals, IRIs and comments are blanked — same length, same offsets,
 * so a `}` inside `"a } b"` or inside `<http://ex/a#b>` is never mistaken for the end of the group.
 */

/**
 * An identifier that is a variable. SPARQL spells one `?name` or `$name`, and the two spell the
 * same variable, so both are read here and the clause is written with `?`, which is the reading a
 * store's error message used.
 */
const VARIABLE = /^[?$]([A-Za-z_][A-Za-z0-9_]*)$/;

/** A projection that contains an aggregate anywhere, including inside an expression. */
const AGGREGATE = /\b(?:COUNT|SUM|AVG|MIN|MAX|SAMPLE|GROUP_CONCAT|MEDIAN|STDDEV)\s*\(/i;

/** The end of the prologue: `PREFIX`/`BASE` before the query form, and nothing else. */
const PROLOGUE = /^(?:\s*(?:PREFIX\s+[^\s<]*\s*<[^>]*>|BASE\s*<[^>]*>))*\s*$/i;

export interface RegroupedAggregate {
  /** The statement with its grouping clause added. */
  readonly query: string;
  /** The plain projected variables it now groups by, as the statement spelled them. */
  readonly keys: readonly string[];
}

/**
 * The statement with its literals, IRIs and comments blanked to spaces.
 *
 * Same length as the input, so an offset found here is an offset there. A comment is blanked rather
 * than cut, because cutting would move every offset after it and the rewrite edits the original.
 */
function masked(text: string): string {
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '"' || char === "'") {
      // A long literal (`"""…"""`, `'''…'''`) is one token in SPARQL and can hold a `{`, a `}` and
      // the word `SELECT`; the closing triple is found before the single quote is considered.
      const triple = text.slice(index, index + 3) === char.repeat(3);
      const stop = char.repeat(triple ? 3 : 1);
      out += ' '.repeat(triple ? 3 : 1);
      index += triple ? 2 : 0;
      while (index + 1 < text.length) {
        if (text[index + 1] === '\\') {
          out += '  ';
          index += 2;
          continue;
        }
        if (text.slice(index + 1, index + 1 + stop.length) === stop) {
          out += ' '.repeat(stop.length);
          index += stop.length;
          break;
        }
        out += ' ';
        index += 1;
      }
      continue;
    }
    if (char === '<' && /^<[A-Za-z][A-Za-z0-9+.-]*:/u.test(text.slice(index, index + 32))) {
      const close = text.indexOf('>', index);
      const stop = close === -1 ? text.length : close + 1;
      out += ' '.repeat(stop - index);
      index = stop - 1;
      continue;
    }
    if (char === '\\') {
      // Outside a literal a backslash only ever escapes one character of a prefixed name, and the
      // archive's own queries spell the separator that way (`:singer\#country`). Reading that `#` as
      // the start of a comment would blank the rest of the line, including the group's closing brace.
      out += '  ';
      index += 1;
      continue;
    }
    if (char === '#') {
      while (index < text.length && text[index] !== '\n') {
        out += ' ';
        index += 1;
      }
      if (index < text.length) out += '\n';
      continue;
    }
    out += char;
  }
  // An unterminated literal ends the scan early; padding keeps the copy's length equal to the
  // statement's, which is the one property every offset below depends on.
  return out.padEnd(text.length, ' ');
}

/** The offsets of the group pattern that follows a projection: the first top-level `{` and its match. */
function groupPatternOf(text: string, from: number): { open: number; close: number } | undefined {
  const open = text.indexOf('{', from);
  if (open === -1) return undefined;
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') {
      depth -= 1;
      if (depth === 0) return { open, close: index };
    }
  }
  return undefined;
}

/**
 * Whether a `GROUP BY` appears at group-pattern depth zero, i.e. whether the statement is grouped.
 *
 * Depth is tracked in the same pass that looks for the keyword rather than precomputed, which also
 * answers the case a keyword-led scan cannot: `}GROUP BY ?a` with no space is a clause at depth zero
 * like any other. A clause inside a subquery — `{ SELECT ?z … GROUP BY ?z }` — is at depth one and is
 * not the statement's own grouping, so it must not stop this rule from adding one.
 */
function groupedAtTop(text: string): boolean {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 0 && (char === 'G' || char === 'g') && /^group\s+by\b/i.test(text.slice(index))) {
      return true;
    }
  }
  return false;
}

/** The projection split into top-level tokens, whitespace-separated and parentheses-aware. */
function projectionTokens(projection: string): readonly string[] {
  const tokens: string[] = [];
  let depth = 0;
  let token = '';
  for (const character of projection) {
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    if (depth === 0 && /\s/.test(character)) {
      if (token !== '') tokens.push(token);
      token = '';
      continue;
    }
    token += character;
  }
  if (token !== '') tokens.push(token);
  return tokens;
}

/**
 * The statement with the grouping clause it is missing, or `undefined` when this rule does not apply.
 *
 * `undefined` rather than the unchanged string, for the reason every rewrite in this package returns
 * it: a rewrite that reported an edit on every statement could not measure its own effect, because
 * the readings could not tell "it ran and moved nothing" from "it did not run".
 */
export function regroupByAggregate(query: string): RegroupedAggregate | undefined {
  const text = masked(query);
  const select = /\bSELECT\b/i.exec(text);
  if (select === null) return undefined;
  // A prologue is allowed before the query form; anything else before `SELECT` means this is not the
  // projection this rule reads (`ASK`, `CONSTRUCT`, `DESCRIBE`, or a statement that already failed).
  // The prologue is read from the *original* text: its IRIs are blanked in the copy, and a blank is
  // not an IRI. Offsets are the same in both, which is why this can mix the two.
  if (!PROLOGUE.test(query.slice(0, select.index))) return undefined;
  const after = select.index + select[0].length;
  const group = groupPatternOf(text, after);
  if (group === undefined) return undefined;
  if (groupedAtTop(text)) return undefined;
  const projection = text.slice(after, group.open);
  if (!AGGREGATE.test(projection)) return undefined;
  const tokens = projectionTokens(projection);
  // `SELECT *` alongside an aggregate is a statement whose columns are only known after execution,
  // so a `GROUP BY` written here would be a guess about which of them are keys.
  if (tokens.includes('*') || tokens.includes('?*')) return undefined;
  const keys: string[] = [];
  for (const token of tokens) {
    const variable = VARIABLE.exec(token);
    if (variable !== null) keys.push(variable[1] as string);
    // A token that starts with the variable sigil and is not a variable (`?a(` truncated by the
    // model, `?a)` left by a bracket this scan did not pair) is a projection this rule cannot read,
    // and one it cannot read is a statement it does not touch. Any other token is an expression or
    // a keyword (`AS`), neither of which can be a grouping key.
    else if (token.startsWith('?') || token.startsWith('$')) return undefined;
  }
  if (keys.length === 0) return undefined;
  const clause = ` GROUP BY ${keys.map((name) => `?${name}`).join(' ')}`;
  const at = group.close + 1;
  return { query: `${query.slice(0, at)}${clause}${query.slice(at)}`, keys };
}
