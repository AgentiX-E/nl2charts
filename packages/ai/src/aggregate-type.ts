/**
 * A numeric aggregate over a column the schema declares non-numeric.
 *
 * SQLite coerces a text column to `0` in `AVG(priority)` and returns `0.0`, so the engine does not
 * fail on a question it cannot answer: it invents a number and the model repeats it. The product
 * guard is syntax-only and has no schema, which is why this check lives where the schema is already
 * in hand — the pipeline — rather than in `inspectSql`.
 *
 * Only `sum`, `avg` and `total` are numeric aggregates. `count` accepts any column and `min`/`max`
 * are defined on text, so none of them is refused. The argument is refused when it is a bare
 * non-numeric column OR an expression that only coerces one:
 *
 * - a cast of a non-numeric column (whatever the target type), because `CAST('high' AS REAL)` is
 *   `0.0` in SQLite rather than a number the column meant;
 * - invariant arithmetic over a non-numeric column (`priority + 0`, `priority * 1`), for the same
 *   reason.
 *
 * A live readability reading found the first shape: the model wrapped the text column in a cast
 * and the engine answered `0`, which the model repeated as the average. Transforms that derive a
 * new numeric value — `CASE`, `length(...)`, numeric arithmetic — stay allowed, because they are
 * the caller computing something the column does not hold rather than coercing its text.
 *
 * Types are matched against two lists rather than an engine affinity table. A column whose catalog
 * type is a numeric spelling is allowed, a column whose type is a text/date/blob spelling is refused,
 * and anything else — a custom type or `untyped` — is unknown and allowed, because a guard that
 * rejects what it cannot classify would refuse valid statements on warehouses with custom type
 * names. An unqualified column is refused only when every table in the statement declares it, and
 * every one of those declarations is non-numeric.
 */
import { tokenize } from '@agentix-e/nl2charts-core';
import type { SchemaColumn, SchemaTable } from './linking.js';
import { tableRefs } from './sql-lex.js';

/** The aggregates whose argument has to be a number. */
const NUMERIC_AGGREGATES = new Set(['sum', 'avg', 'total']);

const NUMERIC_TYPE = /(?:int|real|floa|doub|num|dec|money)/i;
const NON_NUMERIC_TYPE = /(?:char|text|clob|string|date|time|stamp|blob|json|bool|enum)/i;

/** What the guard found: the call, the column it named and the declared type that made it invalid. */
export interface NonNumericAggregate {
  readonly fn: string;
  readonly table: string;
  readonly column: string;
  readonly type: string;
}

type Token = ReturnType<typeof tokenize>[number];

function isKnownNonNumeric(type: string): boolean {
  const trimmed = type.trim();
  return trimmed.length > 0 && !NUMERIC_TYPE.test(trimmed) && NON_NUMERIC_TYPE.test(trimmed);
}

function identifier(token: Token): string | undefined {
  return token.type === 'word' || token.type === 'quoted' ? token.value : undefined;
}

function columnOf(table: SchemaTable, name: string): SchemaColumn | undefined {
  const wanted = name.toLowerCase();
  return table.columns.find((column) => column.name.toLowerCase() === wanted);
}

function tableOf(schema: readonly SchemaTable[], name: string): SchemaTable | undefined {
  const wanted = name.toLowerCase();
  return schema.find((table) => table.table.toLowerCase() === wanted);
}

/**
 * Resolve a token slice that is one bare column reference, or `undefined` when it is not a bare
 * column, cannot be resolved against the schema, or is not known to be non-numeric.
 */
function bareColumnHit(
  tokens: readonly Token[],
  schema: readonly SchemaTable[],
  sql: string,
  fn: string,
): NonNumericAggregate | undefined {
  let qualifier: string | undefined;
  let columnName: string | undefined;
  if (tokens.length === 1) {
    columnName = identifier(tokens[0] as Token);
  } else if (tokens.length === 3 && (tokens[1] as Token).type === 'punct' && (tokens[1] as Token).value === '.') {
    qualifier = identifier(tokens[0] as Token);
    columnName = identifier(tokens[2] as Token);
  }
  if (columnName === undefined) return undefined;

  const refs = tableRefs(sql);
  if (qualifier !== undefined) {
    const ref = refs.find((entry) => entry.alias.toLowerCase() === qualifier.toLowerCase() || entry.table.toLowerCase() === qualifier.toLowerCase());
    if (ref === undefined) return undefined;
    const table = tableOf(schema, ref.table);
    if (table === undefined) return undefined;
    const column = columnOf(table, columnName);
    if (column === undefined || !isKnownNonNumeric(column.type)) return undefined;
    return { fn, table: table.table, column: column.name, type: column.type };
  }

  // An unqualified name: every referenced table has to be known, so a CTE or a derived table cannot
  // be hiding a numeric column with the same name. When all declarations are known, a refusal needs
  // every candidate to be non-numeric; one numeric candidate is enough for SQLite to be answering a
  // legitimate question.
  const tables: SchemaTable[] = [];
  for (const ref of refs) {
    const table = tableOf(schema, ref.table);
    if (table === undefined) return undefined;
    tables.push(table);
  }
  if (tables.length === 0) return undefined;
  const candidates: { table: SchemaTable; column: SchemaColumn }[] = [];
  for (const table of tables) {
    const column = columnOf(table, columnName);
    if (column !== undefined) candidates.push({ table, column });
  }
  if (candidates.length === 0) return undefined;
  if (candidates.some((entry) => !isKnownNonNumeric(entry.column.type))) return undefined;
  const first = candidates[0] as { table: SchemaTable; column: SchemaColumn };
  return { fn, table: first.table.table, column: first.column.name, type: first.column.type };
}

/** Strip parentheses that wrap the whole expression, without crossing an operator between groups. */
function unwrapParens(tokens: readonly Token[]): readonly Token[] {
  let current = tokens;
  for (;;) {
    if (current.length < 2) return current;
    const first = current[0] as Token;
    const last = current[current.length - 1] as Token;
    if (first.type !== 'punct' || first.value !== '(' || last.type !== 'punct' || last.value !== ')') return current;
    let depth = 0;
    let wrapsWhole = true;
    for (let index = 0; index < current.length - 1; index += 1) {
      const token = current[index] as Token;
      if (token.type === 'punct' && token.value === '(') depth += 1;
      else if (token.type === 'punct' && token.value === ')') depth -= 1;
      if (depth === 0) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole) return current;
    current = current.slice(1, -1);
  }
}

/** `CAST(<expr> AS <type>): the inner expression when it is a well-formed cast, else undefined. */
function castInner(tokens: readonly Token[]): readonly Token[] | undefined {
  if (tokens.length < 5) return undefined;
  const head = tokens[0] as Token;
  const open = tokens[1] as Token;
  const last = tokens[tokens.length - 1] as Token;
  if (head.type !== 'word' || head.value.toLowerCase() !== 'cast') return undefined;
  if (open.type !== 'punct' || open.value !== '(') return undefined;
  if (last.type !== 'punct' || last.value !== ')') return undefined;
  let depth = 0;
  let asIndex = -1;
  for (let index = 2; index < tokens.length - 1; index += 1) {
    const token = tokens[index] as Token;
    if (token.type === 'punct' && token.value === '(') depth += 1;
    else if (token.type === 'punct' && token.value === ')') depth -= 1;
    else if (depth === 0 && token.type === 'word' && token.value.toLowerCase() === 'as') {
      asIndex = index;
      break;
    }
  }
  // A cast with no target type token (`CAST(x AS)`) is malformed, and a malformed cast is not a
  // coercion we can attribute.
  if (asIndex === -1 || asIndex >= tokens.length - 2) return undefined;
  return tokens.slice(2, asIndex);
}

/** Keywords that make a token sequence something other than plain arithmetic. */
const NON_ARITHMETIC_WORDS = new Set([
  'as',
  'and',
  'between',
  'case',
  'distinct',
  'else',
  'end',
  'false',
  'filter',
  'in',
  'is',
  'like',
  'not',
  'null',
  'or',
  'over',
  'then',
  'true',
  'when',
]);

const ARITHMETIC_PUNCTUATION = new Set(['(', ')', '.', '+', '-', '*', '/', '%']);

/**
 * Resolve the argument of one aggregate call to the non-numeric column it coerces, if it does.
 *
 * The shapes refused beyond a bare column are the ones that keep the column's text and ask the
 * engine to turn it into a number anyway: a cast, and arithmetic whose only operands are column
 * references and numeric literals. Anything with a function call, a case mapping, or a comparison
 * is a derived value and declines here rather than being guessed at.
 */
function offending(
  args: readonly Token[],
  schema: readonly SchemaTable[],
  sql: string,
  fn: string,
): NonNumericAggregate | undefined {
  const tokens = unwrapParens(args);
  if (tokens.length === 0) return undefined;
  const bare = bareColumnHit(tokens, schema, sql, fn);
  if (bare !== undefined) return bare;
  const inner = castInner(tokens);
  if (inner !== undefined) return offending(inner, schema, sql, fn);

  // A function call inside the argument is a transform this guard does not type; decline.
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    const next = tokens[index + 1] as Token;
    if ((token.type === 'word' || token.type === 'quoted') && next.type === 'punct' && next.value === '(') return undefined;
  }
  for (const token of tokens) {
    if (token.type === 'number') continue;
    if (token.type === 'punct') {
      if (!ARITHMETIC_PUNCTUATION.has(token.value)) return undefined;
      continue;
    }
    if (token.type === 'word') {
      if (NON_ARITHMETIC_WORDS.has(token.value.toLowerCase())) return undefined;
      continue;
    }
    if (token.type === 'quoted') continue;
    return undefined;
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    if (token.type !== 'word' && token.type !== 'quoted') continue;
    const previous = index > 0 ? (tokens[index - 1] as Token) : undefined;
    if (previous !== undefined && previous.type === 'punct' && previous.value === '.') continue;
    const dot = tokens[index + 1] as Token | undefined;
    const right = tokens[index + 2] as Token | undefined;
    let ref: readonly Token[];
    if (dot !== undefined && dot.type === 'punct' && dot.value === '.' && right !== undefined && (right.type === 'word' || right.type === 'quoted')) {
      ref = [token, dot, right];
      index += 2;
    } else {
      ref = [token];
    }
    const hit = bareColumnHit(ref, schema, sql, fn);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** The first numeric aggregate over a known non-numeric column, in statement order. */
export function findNonNumericAggregate(
  sql: string,
  schema: readonly SchemaTable[],
): NonNumericAggregate | undefined {
  let tokens: Token[];
  try {
    tokens = tokenize(sql);
  } catch {
    return undefined;
  }
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const head = tokens[index] as Token;
    const open = tokens[index + 1] as Token;
    if (head.type !== 'word' || open.type !== 'punct' || open.value !== '(') continue;
    const fn = head.value.toLowerCase();
    if (!NUMERIC_AGGREGATES.has(fn)) continue;
    let depth = 1;
    let end = index + 2;
    while (end < tokens.length && depth > 0) {
      const token = tokens[end] as Token;
      if (token.type === 'punct' && token.value === '(') depth += 1;
      if (token.type === 'punct' && token.value === ')') depth -= 1;
      if (depth === 0) break;
      end += 1;
    }
    if (depth !== 0) return undefined;
    const found = offending(tokens.slice(index + 2, end), schema, sql, fn);
    if (found !== undefined) return found;
  }
  return undefined;
}
