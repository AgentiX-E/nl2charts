import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine, Runner } from '@agentix-e/nl2charts-core';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { createConnection } from 'mysql2/promise';
import { Client } from 'pg';
import { CATALOG_TABLE_CAP, foreignKeyHints, readCatalog } from '../src/catalog.js';
import { createDuckDbEngine } from '../src/duckdb.js';
import { createMysqlEngine } from '../src/mysql.js';
import { createPostgresEngine } from '../src/postgres.js';
import { createSqliteEngine } from '../src/sqlite.js';

/**
 * The catalog reader, read against real catalogs.
 *
 * Every case here opens a database and asks it what it holds: SQLite and DuckDB in a file and in
 * memory, PostgreSQL and MySQL against the servers the CI job starts. Nothing is stubbed, and that
 * is the point of the file — every defect this reader can have is a disagreement between what a
 * catalog says and what this code believes it says, and a stub would encode the belief rather than
 * the catalog.
 *
 * The two server dialects are gated on their own URLs, the same way the engine suites are: a laptop
 * without a database skips instead of pretending, and CI sets both.
 */

const directory = mkdtempSync(join(tmpdir(), 'nl2charts-catalog-'));
const sqliteFile = join(directory, 'catalog.sqlite');

const writer = new DatabaseSync(sqliteFile);
writer.exec(`
  create table customers (
    id integer primary key,
    name text not null,
    note
  );
  create table orders (
    id integer primary key,
    customer_id integer references customers(id),
    placed_at text,
    total real
  );
  create table "Order Line" (
    order_id integer references orders(id),
    sku text,
    qty integer
  );
  create view big_orders as select id, total from orders where total > 100;
`);
writer.close();

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

async function sqliteCatalog(maxTables?: number) {
  const engine = await createSqliteEngine({ path: sqliteFile });
  const runner = createRunner({ engine });
  try {
    return await readCatalog(runner, maxTables === undefined ? {} : { maxTables });
  } finally {
    await runner.close();
  }
}

describe('a SQLite catalog', () => {
  it('lists tables and views, in name order', async () => {
    const catalog = await sqliteCatalog();
    expect(catalog.tables.map((table) => table.table)).toEqual(['Order Line', 'big_orders', 'customers', 'orders']);
    expect(catalog.truncated).toBe(false);
  });

  it('reports each column with the engine’s own type spelling', async () => {
    const catalog = await sqliteCatalog();
    const orders = catalog.tables.find((table) => table.table === 'orders');
    expect(orders?.columns).toEqual([
      { name: 'id', type: 'INTEGER' },
      { name: 'customer_id', type: 'INTEGER' },
      { name: 'placed_at', type: 'TEXT' },
      { name: 'total', type: 'REAL' },
    ]);
  });

  it('calls a column with no declared type untyped, and does not invent one', async () => {
    const catalog = await sqliteCatalog();
    const customers = catalog.tables.find((table) => table.table === 'customers');
    // SQLite returns an empty string for `note`; a card that said TEXT would tell the model to
    // compare it as text, and the column holds whatever was written to it.
    expect(customers?.columns.find((column) => column.name === 'note')).toEqual({ name: 'note', type: 'untyped' });
  });

  it('states foreign keys as join hints, one per line', async () => {
    const catalog = await sqliteCatalog();
    expect(catalog.tables.find((table) => table.table === 'orders')?.foreignKeys).toEqual([
      'orders.customer_id = customers.id',
    ]);
    // A quoted table name survives the pragma with its space intact, which is what the hint has to
    // match for the model to be able to join on it.
    expect(catalog.tables.find((table) => table.table === 'Order Line')?.foreignKeys).toEqual([
      'Order Line.order_id = orders.id',
    ]);
  });

  it('gives a table with no foreign key no array at all', async () => {
    const catalog = await sqliteCatalog();
    // Absent rather than empty: an empty list is a claim that the reader looked and the table joins
    // nothing, which is the same claim, and one of the two spellings has to be the one that travels.
    expect(catalog.tables.find((table) => table.table === 'customers')).not.toHaveProperty('foreignKeys');
  });

  it('stops at the cap, says so, and returns a name-ordered prefix', async () => {
    const catalog = await sqliteCatalog(2);
    expect(catalog.tables.map((table) => table.table)).toEqual(['Order Line', 'big_orders']);
    expect(catalog.truncated).toBe(true);
  });

  it('is not truncated when the catalog fits exactly', async () => {
    const catalog = await sqliteCatalog(4);
    expect(catalog.tables).toHaveLength(4);
    // The extra row the capped query asks for is what tells four-from-four apart from four-of-more.
    expect(catalog.truncated).toBe(false);
  });

  it('refuses a cap that is not a positive integer', async () => {
    for (const cap of [0, -1, 1.5]) {
      await expect(sqliteCatalog(cap)).rejects.toSatisfy(
        (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_INVALID_INPUT',
      );
    }
  });
});

describe('a catalog the runner truncates', () => {
  it('says the column read was cut, rather than reporting a narrow table', async () => {
    const engine = await createSqliteEngine({ path: sqliteFile });
    // Two rows is not enough for a four-column table: the reader must not present the two it got as
    // the table's columns, and `columnsTruncated` is the only thing that can say otherwise.
    const runner = createRunner({ engine, maxRows: 2 });
    try {
      const catalog = await readCatalog(runner);
      expect(catalog.columnsTruncated).toBe(true);
    } finally {
      await runner.close();
    }
  });
});

describe('a DuckDB catalog', () => {
  let engine: Engine;
  let runner: Runner;

  beforeAll(async () => {
    engine = await createDuckDbEngine();
    await engine.run('create table customers (id integer primary key, name varchar not null)');
    await engine.run('create table orders (id integer primary key, customer_id integer references customers(id), total double)');
    await engine.run('create table pairs (a integer, b integer, primary key (a, b))');
    await engine.run('create table pair_refs (x integer, y integer, foreign key (x, y) references pairs(a, b))');
    await engine.run('create view big as select * from orders where total > 100');
    runner = createRunner({ engine });
  });

  afterAll(async () => {
    await runner.close();
  });

  it('lists base tables and views together', async () => {
    const catalog = await readCatalog(runner);
    expect(catalog.tables.map((table) => table.table)).toEqual(['big', 'customers', 'orders', 'pair_refs', 'pairs']);
  });

  it('reads a foreign key out of the constraint text DuckDB renders', async () => {
    const catalog = await readCatalog(runner);
    expect(catalog.tables.find((table) => table.table === 'orders')?.foreignKeys).toEqual([
      'orders.customer_id = customers.id',
    ]);
  });

  it('pairs a composite key by position, which is the only pairing that can be true', async () => {
    const catalog = await readCatalog(runner);
    expect(catalog.tables.find((table) => table.table === 'pair_refs')?.foreignKeys).toEqual([
      'pair_refs.x = pairs.a',
      'pair_refs.y = pairs.b',
    ]);
  });
});

describe('the DuckDB constraint parser', () => {
  it('reads the two renderings DuckDB produces', () => {
    expect(foreignKeyHints('t', 'FOREIGN KEY (pid) REFERENCES sales.person(Id)')).toEqual(['t.pid = person.Id']);
    expect(foreignKeyHints('t', 'FOREIGN KEY (p, q) REFERENCES comp(x, y)')).toEqual(['t.p = comp.x', 't.q = comp.y']);
  });

  it('drops a constraint it cannot read exactly', () => {
    // Every one of these would produce a hint that is a guess: an unknown keyword, a list of one
    // column against two, an empty side, a reference with no column.
    for (const text of [
      'UNIQUE (a)',
      'FOREIGN KEY (a) REFERENCES t(x, y)',
      'FOREIGN KEY () REFERENCES t(x)',
      'FOREIGN KEY (a) REFERENCES t()',
      'FOREIGN KEY (a) REFERENCES t',
      '',
    ]) {
      expect(foreignKeyHints('t', text)).toEqual([]);
    }
  });

  it('keeps a quoted name that contains a dot as one name', () => {
    expect(foreignKeyHints('t', 'FOREIGN KEY ("a.b") REFERENCES main."c.d"("e.f")')).toEqual(['t.a.b = c.d.e.f']);
  });

  it('drops a reference whose table name is only spaces', () => {
    // Not hypothetical: the pattern admits a blank between the keyword and the parenthesis, and a
    // blank table is not a table. Answering `t.a = .x` would be a hint the model cannot parse.
    expect(foreignKeyHints('t', 'FOREIGN KEY (a) REFERENCES   (x)')).toEqual([]);
  });
});

describe('a dialect with no catalog query', () => {
  it('is refused by name, and names the dialects it does know', async () => {
    const engine = {
      id: 'warehouse',
      dialect: 'snowflake',
      streaming: false,
      run: async () => ({ columns: [], rows: [] }),
      close: async () => {},
    } as unknown as Engine;
    const runner = createRunner({ engine });
    try {
      await expect(readCatalog(runner)).rejects.toSatisfy((error: unknown) => {
        if (!isNl2ChartsError(error) || error.code !== 'NL2C_E_NOT_SUPPORTED') return false;
        return Array.isArray(error.details['known']) && error.details['known'].length === 4;
      });
    } finally {
      await runner.close();
    }
  });
});

const pgUrl = process.env.PG_TEST_URL;

describe.skipIf(pgUrl === undefined)('a PostgreSQL catalog', () => {
  const table = 'catalog_probe_customers';
  const child = 'catalog_probe_orders';

  beforeAll(async () => {
    const client = new Client({ connectionString: pgUrl });
    await client.connect();
    try {
      await client.query(`drop table if exists ${child}`);
      await client.query(`drop table if exists ${table}`);
      await client.query(`create table ${table} (id integer primary key, name text not null)`);
      await client.query(
        `create table ${child} (id integer primary key, customer_id integer references ${table}(id), memo varchar(64))`,
      );
      await client.query(`comment on column ${child}.memo is 'Free text the customer wrote.'`);
    } finally {
      await client.end();
    }
  });

  it('reads tables, type spellings, comments and foreign keys', async () => {
    const engine = await createPostgresEngine({ connectionString: pgUrl as string });
    const runner = createRunner({ engine });
    try {
      const catalog = await readCatalog(runner);
      const names = catalog.tables.map((entry) => entry.table);
      expect(names).toContain(child);
      const orders = catalog.tables.find((entry) => entry.table === child);
      expect(orders?.columns.find((column) => column.name === 'memo')).toEqual({
        name: 'memo',
        // MySQL and PostgreSQL both spell the width; a card without it hides the number that
        // predicts a truncation.
        type: 'character varying',
        comment: 'Free text the customer wrote.',
      });
      expect(orders?.foreignKeys).toEqual([`${child}.customer_id = ${table}.id`]);
    } finally {
      await runner.close();
    }
  });
});

const mysqlUrl = process.env.MYSQL_TEST_URL;

describe.skipIf(mysqlUrl === undefined)('a MySQL catalog', () => {
  const table = 'catalog_probe_customers';
  const child = 'catalog_probe_orders';

  beforeAll(async () => {
    const admin = await createConnection({ uri: mysqlUrl as string, multipleStatements: true });
    try {
      await admin.query(`drop table if exists ${child}`);
      await admin.query(`drop table if exists ${table}`);
      await admin.query(`create table ${table} (id integer primary key, name varchar(32) not null)`);
      await admin.query(
        `create table ${child} (id integer primary key, customer_id integer,
          memo varchar(64) comment 'Free text the customer wrote.',
          constraint fk_probe foreign key (customer_id) references ${table}(id))`,
      );
    } finally {
      await admin.end();
    }
  });

  it('reads tables, column types with their width, comments and foreign keys', async () => {
    const engine = await createMysqlEngine({ connectionString: mysqlUrl as string });
    const runner = createRunner({ engine });
    try {
      const catalog = await readCatalog(runner);
      const orders = catalog.tables.find((entry) => entry.table === child);
      expect(orders?.columns.find((column) => column.name === 'memo')).toEqual({
        name: 'memo',
        type: 'varchar(64)',
        comment: 'Free text the customer wrote.',
      });
      expect(orders?.foreignKeys).toEqual([`${child}.customer_id = ${table}.id`]);
    } finally {
      await runner.close();
    }
  });
});

/**
 * A catalog that answers nonsense.
 *
 * Every branch this file has for "the catalog said something a card cannot use" needs a catalog that
 * says it, and the four real engines never will: their catalog queries are fixed text returning fixed
 * columns. So the runner is scripted — an implementation of the `Runner` interface rather than a mock
 * library — and what it answers is a row with no column name, a constraint with no text, and a
 * foreign key whose referencing side is empty. The claim under test is the one a hostile or broken
 * catalog makes: the reader skips what it cannot use instead of emitting a nameless column.
 */
describe('a catalog that answers partially', () => {
  /**
   * A runner that answers the three reads by shape.
   *
   * The query text is the only thing that distinguishes them, so it is what the dispatch reads — the
   * same way a real engine does not know which read this is either.
   */
  const scripted = (
    answers: { readonly columns?: readonly Record<string, unknown>[]; readonly keys?: readonly Record<string, unknown>[] },
    dialect = 'sqlite',
  ): Runner => {
    const sql = async (text: string) => ({
      sql: text,
      columns: [],
      rows: text.includes('pragma_table_info') || text.includes('information_schema.columns')
        ? (answers.columns ?? [])
        : text.includes('pragma_foreign_key_list') || text.includes('duckdb_constraints')
          ? (answers.keys ?? [])
          : [{ table_name: 'people' }, { table_name: 'ghost' }],
      rowCount: 0,
      truncated: false,
      provenance: { engine: dialect, dialect, traceId: 't', durationMs: 0, rowCount: 0 },
    });
    return {
      sql,
      stream: async function* () {},
      close: async () => {},
      capabilities: { engine: dialect, dialect, streaming: false, maxRows: 100 },
    } as unknown as Runner;
  };

  it('skips a column with no name, and a column whose table is unknown', async () => {
    const catalog = await readCatalog(
      scripted({
        columns: [
          { table_name: 'people', column_name: null, data_type: 'TEXT' },
          { table_name: null, column_name: 'id', data_type: 'INTEGER' },
          { table_name: 'people', column_name: '   ', data_type: 'TEXT' },
          { table_name: 'people', column_name: 'name', data_type: null },
        ],
      }),
    );
    // One table survives with one column, and the type it never declared reads as the fact rather
    // than as TEXT: the second row's `null` type is SQLite's "no declared type".
    expect(catalog.tables).toEqual([{ table: 'people', columns: [{ name: 'name', type: 'untyped' }] }]);
  });

  it('skips a key row with an empty side, and a table the column read never named', async () => {
    const catalog = await readCatalog(
      scripted({
        columns: [
          { table_name: 'people', column_name: 'id', data_type: 'INTEGER' },
          { table_name: 'people', column_name: 'ref', data_type: 'INTEGER' },
        ],
        keys: [
          { table_name: 'people', column_name: 'id' },
          { table_name: null, column_name: 'id', ref_table: 'x', ref_column: 'y' },
          { table_name: 'people', column_name: 'ref', ref_table: 'people', ref_column: 'id' },
          // The same pairing twice, then a second pairing on the same table: the first must be
          // deduplicated and the second must be kept, because they are one constraint stated twice
          // and two constraints.
          { table_name: 'people', column_name: 'ref', ref_table: 'people', ref_column: 'id' },
          { table_name: 'people', column_name: 'owner', ref_table: 'people', ref_column: 'id' },
        ],
      }),
    );
    // `ghost` was named by the tables read and has no columns, so it is not offered: a card with a
    // name and nothing under it asks the model to invent the columns.
    expect(catalog.tables.map((table) => table.table)).toEqual(['people']);
    expect(catalog.tables[0]?.foreignKeys).toEqual(['people.ref = people.id', 'people.owner = people.id']);
  });

  it('skips a DuckDB constraint with no text', async () => {
    const catalog = await readCatalog(
      scripted(
        {
          columns: [{ table_name: 'people', column_name: 'id', data_type: 'INTEGER' }],
          keys: [{ table_name: 'people', constraint_text: null }],
        },
        'duckdb',
      ),
    );
    expect(catalog.tables[0]).not.toHaveProperty('foreignKeys');
  });
});

describe('the cap', () => {
  it('is a hundred tables, which is already a card at the edge of a prompt', () => {
    expect(CATALOG_TABLE_CAP).toBe(100);
  });
});
