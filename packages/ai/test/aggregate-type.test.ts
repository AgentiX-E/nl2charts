import { describe, expect, it } from 'vitest';
import { findNonNumericAggregate } from '../src/aggregate-type.js';
import type { SchemaTable } from '../src/linking.js';

const schema: readonly SchemaTable[] = [
  {
    table: 'tickets',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'assignee', type: 'TEXT' },
      { name: 'priority', type: 'TEXT' },
      { name: 'hours', type: 'REAL' },
      { name: 'opened_on', type: 'DATE' },
      { name: 'mystery', type: 'untyped' },
    ],
  },
  {
    table: 'teams',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'name', type: 'VARCHAR(80)' },
      { name: 'budget', type: 'DECIMAL(10, 2)' },
    ],
  },
];

describe('a numeric aggregate on a non-numeric column', () => {
  it('is found on a bare text column, case-insensitively', () => {
    expect(findNonNumericAggregate('SELECT AVG(priority) FROM tickets', schema)).toEqual({
      fn: 'avg',
      table: 'tickets',
      column: 'priority',
      type: 'TEXT',
    });
    expect(findNonNumericAggregate('select sum( PRIORITY ) from tickets', schema)).toMatchObject({
      fn: 'sum',
      column: 'priority',
    });
  });

  it('resolves a qualified column through the table alias and quoted identifiers', () => {
    expect(findNonNumericAggregate('SELECT AVG(t."priority") FROM tickets AS t', schema)).toEqual({
      fn: 'avg',
      table: 'tickets',
      column: 'priority',
      type: 'TEXT',
    });
    expect(findNonNumericAggregate('SELECT TOTAL(`teams`.`name`) FROM teams', schema)).toEqual({
      fn: 'total',
      table: 'teams',
      column: 'name',
      type: 'VARCHAR(80)',
    });
  });

  it('finds the aggregate inside a subquery or an expression-free CTE', () => {
    expect(
      findNonNumericAggregate('SELECT x FROM (SELECT AVG(priority) AS x FROM tickets)', schema),
    ).toMatchObject({ fn: 'avg', column: 'priority' });
  });

  it('is not found on numeric or unknown columns, or on count/min/max of text', () => {
    expect(findNonNumericAggregate('SELECT AVG(hours) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT SUM(id) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(mystery) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT COUNT(priority) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT MIN(name), MAX(name) FROM teams', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT COUNT(*) FROM tickets', schema)).toBeUndefined();
  });

  it('refuses a cast of a non-numeric column, because a cast coerces instead of typing it', () => {
    // SQLite turns `'high'` into `0.0` under `CAST(priority AS REAL)`, so an aggregate over the
    // cast is the same fabricated number a bare aggregate would have produced. A live reading
    // surfaced this: the model wrapped the text column in a cast to get past its own schema card
    // and answered "the average priority is 0".
    expect(findNonNumericAggregate('SELECT AVG(CAST(priority AS REAL)) FROM tickets', schema)).toEqual({
      fn: 'avg',
      table: 'tickets',
      column: 'priority',
      type: 'TEXT',
    });
    expect(
      findNonNumericAggregate('SELECT SUM(CAST(t.priority AS INTEGER)) FROM tickets t', schema),
    ).toMatchObject({ fn: 'sum', column: 'priority' });
    expect(
      findNonNumericAggregate('SELECT TOTAL(CAST(opened_on AS NUMERIC)) FROM tickets', schema),
    ).toMatchObject({ fn: 'total', column: 'opened_on' });
    expect(
      findNonNumericAggregate('SELECT AVG(CAST(CAST(priority AS TEXT) AS REAL)) FROM tickets', schema),
    ).toMatchObject({ fn: 'avg', column: 'priority' });
  });

  it('refuses invariant arithmetic that coerces a non-numeric column', () => {
    expect(findNonNumericAggregate('SELECT AVG(priority + 0) FROM tickets', schema)).toMatchObject({
      fn: 'avg',
      column: 'priority',
    });
    expect(findNonNumericAggregate('SELECT SUM(t.priority * 1) FROM tickets t', schema)).toMatchObject({
      fn: 'sum',
      column: 'priority',
    });
    expect(findNonNumericAggregate('SELECT AVG((priority)) FROM tickets', schema)).toMatchObject({
      fn: 'avg',
      column: 'priority',
    });
  });

  it('allows arithmetic and transforms on numeric columns, and functional mappings of text', () => {
    expect(findNonNumericAggregate('SELECT SUM(hours * 2) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(CAST(hours AS REAL)) FROM tickets', schema)).toBeUndefined();
    expect(
      findNonNumericAggregate("SELECT SUM(CASE WHEN priority = 'high' THEN hours ELSE 0 END) FROM tickets", schema),
    ).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(length(assignee)) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(CAST(mystery AS REAL)) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT SUM(ROUND(hours * 2)) FROM tickets', schema)).toBeUndefined();
  });

  it('allows a numeric aggregate when an unqualified name could be numeric in another table', () => {
    const ambiguous: readonly SchemaTable[] = [
      { table: 'a', columns: [{ name: 'value', type: 'TEXT' }] },
      { table: 'b', columns: [{ name: 'value', type: 'REAL' }] },
    ];
    expect(
      findNonNumericAggregate('SELECT AVG(value) FROM a JOIN b ON a.i = b.i', ambiguous),
    ).toBeUndefined();
  });

  it('refuses an unqualified name when every table that carries it declares it non-numeric', () => {
    const allText: readonly SchemaTable[] = [
      { table: 'a', columns: [{ name: 'value', type: 'TEXT' }] },
      { table: 'b', columns: [{ name: 'value', type: 'VARCHAR' }] },
    ];
    expect(findNonNumericAggregate('SELECT AVG(value) FROM a JOIN b ON a.i = b.i', allText)).toMatchObject({
      fn: 'avg',
      column: 'value',
    });
  });

  it('ignores a text literal that looks like a call, and refuses a malformed statement nothing can parse', () => {
    expect(
      findNonNumericAggregate("SELECT 'AVG(priority)' FROM tickets", schema),
    ).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(priority FROM tickets', schema)).toBeUndefined();
  });

  it('refuses a column belonging to a table that is not in the schema, because it cannot be typed', () => {
    expect(findNonNumericAggregate('SELECT AVG(priority) FROM elsewhere', schema)).toBeUndefined();
  });

  it('declines every shape it cannot resolve instead of guessing', () => {
    expect(findNonNumericAggregate('SELECT AVG(x.priority) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(t.priority) FROM unknown t', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(t.nope) FROM tickets t', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(tickets.priority) FROM tickets t', schema)).toMatchObject({
      column: 'priority',
    });
    expect(findNonNumericAggregate('SELECT AVG(t.hours) FROM tickets t', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(priority)', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(nope) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate('SELECT AVG(1) FROM tickets', schema)).toBeUndefined();
    expect(findNonNumericAggregate("SELECT 'unterminated FROM tickets", schema)).toBeUndefined();
  });
});

describe('parenthesised arithmetic and non-numeric tokens', () => {
  it('does not unwrap parentheses that do not wrap the whole argument', () => {
    expect(findNonNumericAggregate('SELECT SUM((priority) + (hours)) FROM tickets', schema)).toMatchObject({
      fn: 'sum',
      column: 'priority',
    });
  });

  it('reads a quoted identifier and declines an expression carrying a string literal', () => {
    expect(findNonNumericAggregate('SELECT SUM("priority" + 0) FROM tickets', schema)).toMatchObject({
      fn: 'sum',
      column: 'priority',
    });
    expect(findNonNumericAggregate("SELECT SUM(priority + 'x') FROM tickets", schema)).toBeUndefined();
  });
});
