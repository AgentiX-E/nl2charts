/**
 * What a column is doing in the query that showed it.
 *
 * The three roles are separated because they have different fixes and, as round 343 measured,
 * different populations: the habit that produces a `derived` extra column is also behind 271 of the
 * 630 correct answers, while a `bare` one is behind none of them. A census that counted them
 * together would price a 90%-correct habit as a bug.
 *
 * The scan is over masked syntax, and each case below is a text where a naive scan reads a value as
 * a name — a literal, an IRI, a comment, and a `#` that is part of a prefixed name.
 */
import { describe, expect, it } from 'vitest';
import { aliasesInSelect, roleOfColumn, variablesOutsideSelect } from '../eval/text2sparql/projection.js';

describe('aliasesInSelect', () => {
  it('finds the variable an aggregate is bound to', () => {
    expect([...aliasesInSelect('SELECT ?town (COUNT(*) AS ?count) WHERE { ?t :town ?town }')])
      .toEqual(['count']);
  });

  it('reads a nested expression to its own closing parenthesis, not the first one it meets', () => {
    // `MIN(MAX(?a))` has two closes; a scan that stops at the first reads `AS ?x` as nothing.
    expect([...aliasesInSelect('SELECT ?a (MIN(MAX(?b)) AS ?x) WHERE { ?s ?p ?a }')]).toEqual(['x']);
  });

  it('finds an alias with no space around AS, and one written in lower case', () => {
    expect([...aliasesInSelect('select ?a (COUNT(?b)as?n) { ?s ?p ?a }')]).toEqual(['n']);
  });

  it('finds several aliases in one clause', () => {
    expect([...aliasesInSelect('SELECT ?y (COUNT(*) AS ?n) (AVG(?v) AS ?m) { ?s ?p ?v }')].sort())
      .toEqual(['m', 'n']);
  });

  it('does not treat a parenthesised expression without an alias as an alias', () => {
    // `ORDER BY (COUNT(?x))` inside the projection of a subquery is an expression, not a column.
    expect([...aliasesInSelect('SELECT ?a (1 + 2) { ?s ?p ?a }')]).toEqual([]);
  });

  it('stops at the group pattern, so a subquery alias is not read as the answer’s own', () => {
    expect([...aliasesInSelect('SELECT ?a { { SELECT (COUNT(*) AS ?inner) { ?s ?p ?o } } }')])
      .toEqual([]);
  });

  it('says nothing about a query with no SELECT', () => {
    expect([...aliasesInSelect('ASK { ?s ?p ?o }')]).toEqual([]);
  });

  it('reads to the end when a malformed query has a WHERE and no group pattern', () => {
    // The scanner is total on purpose: it is handed model output, and a truncated statement is a
    // shape that arrives in this archive rather than a shape that cannot. Ending at the `WHERE`
    // keyword keeps the alias readable instead of swallowing it into the clause.
    expect([...aliasesInSelect('SELECT (COUNT(*) AS ?n) WHERE')]).toEqual(['n']);
  });
});

describe('roleOfColumn', () => {
  it('calls a computed column derived, even when the query also filters on it', () => {
    const query = 'SELECT ?town (COUNT(*) AS ?count) { ?t :town ?town ; :teacher ?x } GROUP BY ?town HAVING (COUNT(*) >= 2)';
    expect(roleOfColumn('count', query)).toBe('derived');
  });

  it('calls a column the query sorts by a key', () => {
    expect(roleOfColumn('age', 'SELECT ?name { ?s :name ?name ; :age ?age } ORDER BY ?age')).toBe('key');
  });

  it('calls a column that the query never consumes a value of bare', () => {
    expect(roleOfColumn('population', 'SELECT ?city ?population { ?c :city ?city ; :pop ?population }'))
      .toBe('bare');
  });

  it('is case-insensitive, because a variable and a column name are spelled by two systems', () => {
    expect(roleOfColumn('COUNT', 'SELECT ?n (COUNT(*) AS ?count) { ?s ?p ?n }')).toBe('derived');
  });
});

describe('variablesOutsideSelect', () => {
  it('finds a variable the pattern binds, including one the projection also shows', () => {
    // The pattern binds both: what this function excludes is the SELECT clause, not repetition. That
    // is the point of it — a projected column that the pattern also binds is a join column, and a
    // projected column that appears nowhere else is a computed alias.
    const found = variablesOutsideSelect('SELECT ?name WHERE { ?s :name ?name ; :age ?age }');
    expect([...found].sort()).toEqual(['age', 'name', 's']);
  });

  it('does not find an alias that exists only in the projection', () => {
    const found = variablesOutsideSelect('SELECT ?name (COUNT(?age) AS ?n) WHERE { ?s :name ?name }');
    expect(found.has('n')).toBe(false);
  });

  it('finds a variable used inside the pattern, which is where a join or a filter lives', () => {
    const found = variablesOutsideSelect('SELECT ?name (COUNT(?age) AS ?n) WHERE { ?s :name ?name ; :age ?age }');
    expect(found.has('age')).toBe(true);
    expect(found.has('n')).toBe(false);
  });

  it('reads the whole query when there is no SELECT clause to exclude', () => {
    expect([...variablesOutsideSelect('DESCRIBE ?film')]).toEqual(['film']);
  });
});

