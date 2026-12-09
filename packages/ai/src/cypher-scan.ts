/**
 * Reading a Cypher statement's text without executing it.
 *
 * Three rewrites in this package edit a statement rather than asking the model for another one: the
 * arrow repair, the column trim, and the regrouping. All three need the same three primitives — a
 * copy of the statement with its literals blanked, the offset of the clause they may edit, and the
 * offsets of the comma-separated items inside it — and a second copy of "where a projection list
 * ends" is a second answer to a question that has one.
 *
 * These are scans, not a parser. Each one answers exactly one question and says which: a scanner
 * that also validated the statement would be a parser, and a parser is a different contract with a
 * different failure mode (it can refuse a statement the engine would have run).
 */

/** The keywords that end a projection list. `UNION` ends the whole statement's block. */
export const TERMINATORS = /^(?:ORDER|SKIP|LIMIT|UNION)\b/i;

/**
 * The characters inside string literals, blanked to spaces.
 *
 * Same length and the same positions as the input, so a `RETURN` found in this copy is a `RETURN`
 * at the same offset in the query. A literal that spells the word is data, and a projection list
 * that started at it would be a list read out of a value.
 */
export function masked(statement: string): string {
  let out = '';
  let quote: string | undefined;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index] as string;
    if (quote !== undefined) {
      if (char === '\\') {
        out += '  ';
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      out += ' ';
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += ' ';
      continue;
    }
    out += char;
  }
  return out;
}

/** The offset of the last `RETURN` at bracket depth zero, or -1. */
export function topLevelReturn(text: string): number {
  let depth = 0;
  let found = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (
      depth === 0 &&
      (char === 'R' || char === 'r') &&
      /^return\b/i.test(text.slice(index, index + 7)) &&
      !/[A-Za-z0-9_`]/.test(text[index - 1] ?? ' ')
    ) {
      found = index;
    }
  }
  return found;
}

/**
 * Where the projection list ends: the start of the first top-level `ORDER`/`SKIP`/`LIMIT`/`UNION`,
 * walked back over the whitespace that belongs to the list.
 */
export function listEnd(text: string, from: number): number {
  let depth = 0;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (depth === 0 && TERMINATORS.test(text.slice(index, index + 6)) && !/[A-Za-z0-9_`]/.test(text[index - 1] as string)) {
      let end = index;
      while (end > from && /\s/.test(text[end - 1] as string)) end -= 1;
      return end;
    }
  }
  return text.length;
}

/** The projection items as `[start, end)` offsets, split on top-level commas only. */
export function items(text: string, from: number, to: number): [number, number][] {
  const parts: [number, number][] = [];
  let depth = 0;
  let start = from;
  for (let index = from; index < to; index += 1) {
    const char = text[index] as string;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push([start, index]);
      start = index + 1;
    }
  }
  parts.push([start, to]);
  return parts;
}
