import { describe, expect, it } from 'vitest';
import { TARGET_SHAPES, TARGET_KINDS, parseTarget } from '../src/target.js';

/**
 * The four shapes a `--db` argument may take, and the refusals.
 *
 * The refusal is the part worth testing: a host that guessed would open the wrong engine and report a
 * filesystem error for a wrong argument, which sends the reader to the wrong place entirely.
 */
describe('a target is classified by what it says it is', () => {
  it('opens a file engine for a file', () => {
    expect(parseTarget('sales.duckdb')).toEqual({ kind: 'duckdb', value: 'sales.duckdb', readOnly: true });
    expect(parseTarget('warehouse.ddb')).toEqual({ kind: 'duckdb', value: 'warehouse.ddb', readOnly: true });
    expect(parseTarget('local.db')).toEqual({ kind: 'sqlite', value: 'local.db', readOnly: true });
    expect(parseTarget('Local.SQLite')).toEqual({ kind: 'sqlite', value: 'Local.SQLite', readOnly: true });
  });

  it('opens a server engine for a connection string', () => {
    expect(parseTarget('postgres://u:p@host:5432/db').kind).toBe('postgres');
    expect(parseTarget('postgresql://u@host/db').kind).toBe('postgres');
    expect(parseTarget('mysql://u:p@host:3306/db').kind).toBe('mysql');
  });

  it('reads the scheme before the suffix, because a database may be named after one', () => {
    // `postgres://host/db.sqlite` is a server whose database happens to end in `.sqlite`. Matching the
    // suffix first would open it as a file and report it missing — a wrong answer with a real error.
    const target = parseTarget('postgres://host/db.sqlite');
    expect(target.kind).toBe('postgres');
    expect(target.value).toBe('postgres://host/db.sqlite');
  });

  it('opens :memory: writable, because DuckDB refuses an in-memory database read-only', () => {
    // Measured, not assumed: `readOnly: true` with `:memory:` fails at launch with
    // `Cannot launch in-memory database in read-only mode`, and `:memory:` is the first thing a reader
    // tries. Nothing is on disk to protect, and the statement guard is what refuses a write.
    expect(parseTarget(':memory:')).toEqual({ kind: 'duckdb', value: ':memory:', readOnly: false });
  });

  it('refuses what it cannot place, naming the argument and every shape it accepts', () => {
    expect(() => parseTarget('sales.csv')).toThrow('cannot tell what "sales.csv" is');
    expect(() => parseTarget('sales.csv')).toThrow(TARGET_SHAPES);
    expect(() => parseTarget('')).toThrow('--db needs a value');
    // A bare word is not a guess: `orders` is as likely a directory as a database.
    expect(() => parseTarget('orders')).toThrow('cannot tell what "orders" is');
  });

  it('names four engines, and every one of them is reachable from a shape the usage prints', () => {
    // The set and the prose are two statements about the same thing, so the test holds them together:
    // a fifth engine added to `TARGET_KINDS` without a sentence in `TARGET_SHAPES` is a kind nobody can
    // ask for.
    expect([...TARGET_KINDS]).toEqual(['duckdb', 'sqlite', 'postgres', 'mysql']);
    const reachable = [parseTarget('x.duckdb'), parseTarget('x.db'), parseTarget('postgres://h/d'), parseTarget('mysql://h/d')];
    expect(reachable.map((target) => target.kind)).toEqual([...TARGET_KINDS]);
  });
});
