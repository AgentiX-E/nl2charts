import type { CanonicalValue, Runner } from '@agentix-e/nl2charts-core';
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/**
 * The catalog, read out of the database that is open.
 *
 * ## Why this file exists
 *
 * `ask_question` takes the tables the statement may read, and until now every caller had to
 * supply them: the tool refused a call with no schema rather than inventing one, which is the
 * right refusal and an impossible user experience. A client that has to send the schema before it
 * can ask a question has to know the schema, and a client that knows the schema does not need the
 * question answered. Every arm under `eval/` escaped the problem by carrying its own schema from
 * the corpus; the product had nothing.
 *
 * So the reader is the missing half of the capability, and it lives here rather than in `mcp`
 * because the four catalogs are four dialects: `sqlite_master`, `information_schema`,
 * `duckdb_constraints()`. `mcp` may not depend on `node` (PLT4), and a server that carried four
 * catalog dialects would be a server that carries a driver's vocabulary.
 *
 * ## What it reads, and what it refuses to invent
 *
 * Tables (and views), their columns with the engine's own type spelling, column comments where the
 * catalog stores them, and foreign keys as join hints. Four facts, and only facts: a column the
 * catalog calls `INTEGER` is reported as `INTEGER`, not normalised to a portable type. A schema
 * card is a claim about *this* database, and a normalisation layer would make two engines with the
 * same schema render differently from the same engine.
 *
 * Two places where the catalog says less than a card needs, and what happens instead:
 *
 * 1. **A column can have no declared type.** SQLite allows it and returns an empty string. The
 *    card needs a type, and `INTEGER` would be a lie — the column holds whatever was written to
 *    it. It is reported as `untyped`, which is the fact.
 * 2. **DuckDB states a foreign key only as rendered text.** `duckdb_constraints()` returns
 *    `FOREIGN KEY (customer_id) REFERENCES customers(id)` and no columns. That string is produced
 *    by DuckDB from its own constraint, so parsing its canonical shape is a read and not a guess —
 *    but a shape this file cannot parse exactly is dropped rather than approximated, because a
 *    join hint that is wrong is worse than no hint: the model will use it.
 *
 * ## The cap
 *
 * A warehouse has more tables than a prompt can hold, so the read stops at `maxTables` (100 by
 * default) in name order. Name order is arbitrary — it is a prefix, not a ranking — which is why
 * the result says `truncated` rather than quietly returning a hundred tables as if they were the
 * schema. A caller that needs the rest asks the database for them by name.
 */

/** One column, as the catalog states it. */
export interface CatalogColumn {
  /** The column's own name, in the case the catalog stores. */
  readonly name: string;
  /** The engine's spelling of the type, or `untyped` when the catalog declares none. */
  readonly type: string;
  /** The catalog's comment for the column, when it has one. Business meaning, in the database. */
  readonly comment?: string;
}

/** One table, as the catalog states it. */
export interface CatalogTable {
  /** Unqualified table name. The reader reads one schema — see `current_schema()` in the queries. */
  readonly table: string;
  readonly columns: readonly CatalogColumn[];
  /** Join hints, one per line, in the form `orders.customer_id = customers.id`. */
  readonly foreignKeys?: readonly string[];
}

/** What the reader found, and what it could not fit. */
export interface Catalog {
  readonly tables: readonly CatalogTable[];
  /** True when the catalog holds more tables than `maxTables`: `tables` is a name-ordered prefix. */
  readonly truncated: boolean;
  /** True when the column read itself hit the runner's row cap, so a table may list fewer columns. */
  readonly columnsTruncated: boolean;
}

export interface CatalogOptions {
  /** How many tables to read. Defaults to `CATALOG_TABLE_CAP`; a positive integer or the call fails. */
  readonly maxTables?: number;
}

/**
 * How many tables one read may return.
 *
 * Not a performance number: a hundred tables of ten columns is already a schema card at the edge of
 * what a prompt can hold, and the pipeline's own budget trims it from there. The number is the point
 * where this reader stops claiming the schema is small enough to send whole.
 */
export const CATALOG_TABLE_CAP = 100;

type Row = Readonly<Record<string, CanonicalValue>>;

/**
 * The four catalogs.
 *
 * One query each, three facts each, and the differences are the engines' rather than this file's:
 * SQLite has no `information_schema` and no column comments, MySQL calls the type `column_type` and
 * stores the comment on the column, PostgreSQL keeps comments in `pg_description` and reaches them
 * through `col_description`, DuckDB states referential constraints as text.
 *
 * The tables query ends with `order by` so a `limit` can be appended for the cap; the other two read
 * the whole catalog, because a column read filtered by a list of names would need a different
 * placeholder syntax on four engines and that is a bug generator, not an optimisation.
 */
interface CatalogQueries {
  readonly tables: string;
  readonly columns: string;
  readonly foreignKeys: string;
}

const QUERIES: Readonly<Record<string, CatalogQueries>> = {
  sqlite: {
    tables: `select name as table_name from sqlite_master
      where type in ('table', 'view') and name not like 'sqlite_%'
      order by name`,
    // The table-valued pragma takes the outer table's name as an argument, so one query lists every
    // column in the database. `pragma table_info(x)` cannot express this — `pragma` is a statement
    // and the guard forbids it — while `pragma_table_info(x)` is a function and reads as one.
    columns: `select m.name as table_name, p.name as column_name, p.type as data_type
      from sqlite_master m join pragma_table_info(m.name) p
      where m.type in ('table', 'view') and m.name not like 'sqlite_%'
      order by m.name, p.cid`,
    foreignKeys: `select m.name as table_name, f."from" as column_name,
        f."table" as ref_table, f."to" as ref_column
      from sqlite_master m join pragma_foreign_key_list(m.name) f
      where m.type = 'table'
      order by m.name, f.id, f.seq`,
  },
  duckdb: {
    tables: `select table_name as table_name from information_schema.tables
      where table_schema = current_schema()
      order by table_name`,
    columns: `select table_name as table_name, column_name as column_name, data_type as data_type
      from information_schema.columns
      where table_schema = current_schema()
      order by table_name, ordinal_position`,
    // The only structured source DuckDB offers is a rendering; `foreignKeyHints` parses it and
    // drops what it cannot parse exactly.
    foreignKeys: `select table_name as table_name, constraint_text as constraint_text
      from duckdb_constraints()
      where constraint_type = 'FOREIGN KEY'
      order by table_name, constraint_index`,
  },
  postgres: {
    tables: `select table_name as table_name from information_schema.tables
      where table_schema = current_schema()
      order by table_name`,
    // `data_type` is `USER-DEFINED` for every enum and domain, which is a type name that says
    // nothing; `udt_name` says what it is. Comments live in the catalog proper, and `col_description`
    // is the one function that reads them for a column of a known relation.
    columns: `select c.table_name as table_name, c.column_name as column_name,
        case when c.data_type = 'USER-DEFINED' then c.udt_name else c.data_type end as data_type,
        col_description(
          (quote_ident(c.table_schema) || '.' || quote_ident(c.table_name))::regclass,
          c.ordinal_position
        ) as comment
      from information_schema.columns c
      where c.table_schema = current_schema()
      order by c.table_name, c.ordinal_position`,
    // `information_schema.constraint_column_usage` loses the position of a column inside a composite
    // key, so a two-column foreign key comes back as four pairings and three of them are wrong. The
    // catalog's own `conkey`/`confkey` arrays are parallel, and `unnest` over both pairs them by
    // position — which is what a composite key means.
    foreignKeys: `select rel.relname as table_name, a.attname as column_name,
        rrel.relname as ref_table, ra.attname as ref_column
      from pg_constraint c
      join pg_class rel on rel.oid = c.conrelid
      join pg_namespace n on n.oid = rel.relnamespace
      join pg_class rrel on rrel.oid = c.confrelid
      join lateral unnest(c.conkey, c.confkey) as k(attnum, refattnum) on true
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
      join pg_attribute ra on ra.attrelid = c.confrelid and ra.attnum = k.refattnum
      where c.contype = 'f' and n.nspname = current_schema()
      order by rel.relname, a.attnum`,
  },
  mysql: {
    // Every selected column is aliased, and MySQL is why: its `information_schema` labels an
    // unaliased column in upper case (`TABLE_NAME`), so a reader that read `row.table_name` would
    // find nothing on MySQL 8 and everything on MariaDB — which is how this passed locally and
    // failed in CI. An explicit alias is the label on every engine, rather than a dialect's habit.
    tables: `select table_name as table_name from information_schema.tables
      where table_schema = database()
      order by table_name`,
    // `column_type` rather than `data_type`: MySQL's own word carries the width (`varchar(64)`,
    // `tinyint(1)`), and a card that said `varchar` would be hiding the one number a model needs to
    // predict a truncation.
    columns: `select table_name as table_name, column_name as column_name,
        column_type as data_type, column_comment as comment
      from information_schema.columns
      where table_schema = database()
      order by table_name, ordinal_position`,
    foreignKeys: `select table_name as table_name, column_name as column_name,
        referenced_table_name as ref_table, referenced_column_name as ref_column
      from information_schema.key_column_usage
      where table_schema = database() and referenced_table_name is not null
      order by table_name, ordinal_position`,
  },
};

/** A cell as text, or `undefined` when the catalog said nothing. */
function text(row: Row, key: string): string | undefined {
  // `?? null` first, so a row that simply lacks the column and a row whose value is SQL null are one
  // case rather than two: both mean the catalog said nothing, and a reader that told them apart would
  // have a branch no catalog can reach.
  const value = row[key] ?? null;
  if (value === null) return undefined;
  // A template literal rather than a `typeof` fan-out: every driver spells a catalog cell its own way
  // (strings here, numbers on some engines), and the conversion is the same for all of them.
  const trimmed = `${value}`.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * The name at the end of a possibly qualified, possibly quoted identifier.
 *
 * `sales.person` → `person`, `"Order Line"` → `Order Line`. The catalog this reader builds is one
 * schema deep, so a hint that names another schema names a table the card cannot contain; keeping
 * the qualifier would put `sales.person` in front of a model that has only seen `person`.
 */
function bareName(identifier: string): string {
  const trimmed = identifier.trim();
  // A quoted tail is the name itself, and any dot inside the quotes is part of it: `sales."a.b"`
  // names the table `a.b` in the schema `sales`. Matched as a tail rather than by walking quote
  // positions, because "the last quoted segment" is one rule and every other spelling of it is an
  // index arithmetic that has to be right twice.
  const quoted = /"((?:[^"]|"")*)"\s*$/.exec(trimmed);
  if (quoted !== null) return (quoted[1] as string).replace(/""/g, '"');
  const dot = trimmed.lastIndexOf('.');
  return (dot === -1 ? trimmed : trimmed.slice(dot + 1)).trim();
}

/** The comma-separated names inside one pair of parentheses. */
function nameList(text: string): string[] {
  return text
    .split(',')
    .map((entry) => bareName(entry))
    .filter((entry) => entry.length > 0);
}

/**
 * Join hints from DuckDB's rendered constraint.
 *
 * The shape is DuckDB's own: `FOREIGN KEY (pid) REFERENCES sales.person(Id)`, with a composite key
 * rendered as `FOREIGN KEY (p, q) REFERENCES comp(x, y)`. Both sides are paired by position, and the
 * pairing is only a fact when the two lists are the same length — a constraint this file cannot read
 * exactly returns nothing rather than one hint per column, because `p = x` and `p = y` are different
 * claims and only one of them can be true.
 */
export function foreignKeyHints(table: string, constraint: string): readonly string[] {
  const match = /^FOREIGN KEY \(([^)]*)\) REFERENCES ([^(]+)\(([^)]*)\)$/.exec(constraint.trim());
  if (match === null) return [];
  // Three capture groups the pattern requires, so a match that exists has all three; the casts say
  // that once instead of three `?? ''` branches no rendering can reach.
  const own = match[1] as string;
  const refTable = match[2] as string;
  const refColumns = match[3] as string;
  const columns = nameList(own);
  const refs = nameList(refColumns);
  if (columns.length === 0 || columns.length !== refs.length) return [];
  const parent = bareName(refTable);
  if (parent.length === 0) return [];
  return columns.map((column, index) => `${table}.${column} = ${parent}.${refs[index] as string}`);
}

/** The tables query with the cap appended, which every one of the four dialects accepts. */
function cappedTables(sql: string, cap: number): string {
  // `cap + 1` so "exactly at the cap" and "more than the cap" are distinguishable without a count
  // query: the extra row is the evidence that something was left behind.
  return `${sql} limit ${cap + 1}`;
}

/**
 * Read the catalog of the database behind `runner`.
 *
 * The runner rather than the engine: every statement here is a `select`, the guard already admits
 * those, and the row cap that bounds a hostile table also bounds a table with ten thousand columns.
 * It also means the reader works against a host that supplied its own engine, which is what the
 * `Engine` contract is for.
 *
 * A dialect with no query is refused rather than answered with an empty catalog: "this database has
 * no tables" and "this reader does not know this database" are different facts, and a server that
 * reported the first when it meant the second would offer a tool that answers every question with
 * an empty schema.
 */
export async function readCatalog(runner: Runner, options: CatalogOptions = {}): Promise<Catalog> {
  const dialect = runner.capabilities.dialect;
  const queries = QUERIES[dialect];
  if (queries === undefined) {
    throw toNl2ChartsError(
      'NL2C_E_NOT_SUPPORTED',
      `no catalog query for dialect "${dialect}"`,
      undefined,
      { dialect, known: Object.keys(QUERIES) },
    );
  }
  const cap = options.maxTables ?? CATALOG_TABLE_CAP;
  if (!Number.isInteger(cap) || cap < 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `maxTables must be a positive integer; got ${String(cap)}`);
  }

  const tableRows = await runner.sql(cappedTables(queries.tables, cap));
  const names: string[] = [];
  for (const row of tableRows.rows) {
    const name = text(row, 'table_name');
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  const truncated = names.length > cap;
  const kept = names.slice(0, cap);

  const columnRows = await runner.sql(queries.columns);
  const columnsByTable = new Map<string, CatalogColumn[]>();
  for (const row of columnRows.rows) {
    const table = text(row, 'table_name');
    const name = text(row, 'column_name');
    if (table === undefined || name === undefined) continue;
    const comment = text(row, 'comment');
    const column: CatalogColumn = {
      name,
      // An empty type is SQLite's way of saying the column has no declared type. `untyped` is the
      // fact; `INTEGER` or `TEXT` would be a guess with a model's confidence behind it.
      type: text(row, 'data_type') ?? 'untyped',
      ...(comment === undefined ? {} : { comment }),
    };
    const existing = columnsByTable.get(table);
    if (existing === undefined) columnsByTable.set(table, [column]);
    else existing.push(column);
  }

  const keyRows = await runner.sql(queries.foreignKeys);
  const hintsByTable = new Map<string, string[]>();
  for (const row of keyRows.rows) {
    const table = text(row, 'table_name');
    if (table === undefined) continue;
    const hints = dialect === 'duckdb' ? duckdbHints(row, table) : keyHints(row, table);
    if (hints.length === 0) continue;
    const existing = hintsByTable.get(table);
    if (existing === undefined) hintsByTable.set(table, [...hints]);
    // The same pairing can be stated twice — SQLite's pragma reports one row per key column per
    // constraint and a table can be constrained twice — so a hint is added once.
    else for (const hint of hints) if (!existing.includes(hint)) existing.push(hint);
  }

  const tables: CatalogTable[] = [];
  for (const name of kept) {
    const columns = columnsByTable.get(name);
    // A table the tables query named and the column query did not is a relation with no columns the
    // caller may read (view privileges, or a table dropped between the two reads). Offering it would
    // be a card with a name and nothing under it, which asks the model to invent columns.
    if (columns === undefined || columns.length === 0) continue;
    const foreignKeys = hintsByTable.get(name);
    tables.push({
      table: name,
      columns,
      ...(foreignKeys === undefined ? {} : { foreignKeys }),
    });
  }

  return { tables, truncated, columnsTruncated: columnRows.truncated };
}

/** The hints a relational catalog states as columns, one row per key column. */
function keyHints(row: Row, table: string): readonly string[] {
  const column = text(row, 'column_name');
  const refTable = text(row, 'ref_table');
  const refColumn = text(row, 'ref_column');
  if (column === undefined || refTable === undefined || refColumn === undefined) return [];
  return [`${table}.${column} = ${refTable}.${refColumn}`];
}

/** The hints DuckDB states as one rendered constraint per table. */
function duckdbHints(row: Row, table: string): readonly string[] {
  const constraint = text(row, 'constraint_text');
  if (constraint === undefined) return [];
  return foreignKeyHints(table, constraint);
}
