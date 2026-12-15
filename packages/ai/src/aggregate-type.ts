/**
 * A numeric aggregate over a column the schema declares non-numeric.
 *
 * SQLite coerces a text column to `0` in `AVG(priority)` and returns `0.0`, so the engine does not
 * fail on a question it cannot answer: it invents a number and the model repeats it. The product
 * guard is syntax-only and has no schema, which is why this check lives where the schema is already
 * in hand — the pipeline — rather than in `inspectSql`.
 *
 * Only `sum`, `avg` and `total` are numeric aggregates. `count` accepts any column and `min`/`max`
 * are defined on text, so none of them is refused. The argument has to be a bare column reference:
 * a cast or an arithmetic expression is the caller saying what type they intend, and parsing
 * arbitrary expressions to guess otherwise would reject statements SQLite can evaluate.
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
 * Resolve the bare column inside one aggregate call, or `undefined` when it is not a bare column,
 * cannot be resolved against the schema, or is not known to be non-numeric.
 */
function offending(
  args: readonly Token[],
  schema: readonly SchemaTable[],
  sql: string,
  fn: string,
): NonNumericAggregate | undefined {
  let qualifier: string | undefined;
  let columnName: string | undefined;
  if (args.length === 1) {
    columnName = identifier(args[0] as Token);
  } else if (args.length === 3 && (args[1] as Token).type === 'punct' && (args[1] as Token).value === '.') {
    qualifier = identifier(args[0] as Token);
    columnName = identifier(args[2] as Token);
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
