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
import { aliasesInSelect, modifierVariables, roleOfColumn } from '../eval/text2sparql/projection.js';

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

describe('modifierVariables', () => {
  it('finds the variable the answer sorts by', () => {
    expect([...modifierVariables('SELECT ?name WHERE { ?s :name ?name ; :age ?age } ORDER BY ?age')])
      .toEqual(['age']);
  });

  it('reads an IRI as one token, so a `#` inside it is not the start of a comment', () => {
    // This is the archive's own spelling: `<http://valuenet/ontop/cars_data#year>`. A scan that does
    // not mask the IRI blanks the rest of the line at that `#` and loses the ORDER BY variable with
    // it, which turns every key into a `bare` column.
    const query = 'SELECT ?a WHERE { ?s <http://valuenet/ontop/cars_data#year> ?a } ORDER BY ?a';
    expect(modifierVariables(query).has('a')).toBe(true);
  });

  it('skips a quote escaped inside a literal rather than ending the literal at it', () => {
    const query = 'SELECT ?a WHERE { ?s :p "a\\"b" } ORDER BY ?a';
    expect(modifierVariables(query).has('a')).toBe(true);
  });

  it('finds one used by GROUP BY and by HAVING', () => {
    const query = 'SELECT ?town WHERE { ?t :town ?town ; :teacher ?x } GROUP BY ?town HAVING (COUNT(?x) > 1)';
    expect([...modifierVariables(query)].sort()).toEqual(['town', 'x']);
  });

  it('does not call a variable a key just because the pattern binds it', () => {
    // Every projected variable is bound inside the braces. Reading "outside the projection" instead
    // of "after the pattern" would make all 29 extra columns keys, which is the mistake this test
    // exists to make impossible.
    const query = 'SELECT ?city ?population WHERE { ?c :city ?city ; :pop ?population }';
    expect(modifierVariables(query).size).toBe(0);
  });

  it('does not read a variable name out of a literal or a comment', () => {
    const query = 'SELECT ?a WHERE { ?s :p ?a } # ?hidden\nORDER BY ?a';
    const found = modifierVariables(query);
    expect(found.has('hidden')).toBe(false);
    expect(found.has('a')).toBe(true);
  });

  it('keeps a prefixed name whose local part holds an escaped hash', () => {
    // `\#` is not a comment; an unescaped `#` is, and everything after it is not read.
    expect(modifierVariables('SELECT ?n { ?s :singer\\#name ?n } ORDER BY ?n').has('n')).toBe(true);
    expect(modifierVariables('SELECT ?n { ?s :singer#name ?n } ORDER BY ?n').has('n')).toBe(false);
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
