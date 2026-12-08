import { describe, expect, it } from 'vitest';
import { inspectGraphStatement } from '../src/graph-engines.js';
import { graphStatementHead, sparqlProjection } from '../src/statement-guard.js';

// The guard is a lexer, not a regex. Each case below is a statement a real caller writes and
// that a correct SPARQL/Cypher lexer must classify by token class, not by substring: a prefixed
// name is not a keyword, a variable named `?add` is not the `ADD` update, and the `;` that
// separates two triples in one group graph pattern is not the `;` that separates two statements.

describe('inspectGraphStatement — declaration prologue', () => {
  it('accepts a query that declares a prefix', () => {
    expect(inspectGraphStatement('PREFIX ex: <http://ex/>\nSELECT ?s WHERE { ?s ex:pop ?o }', 'sparql')).toEqual({
      ok: true,
    });
  });

  it('accepts BASE before and after a prefix declaration', () => {
    expect(inspectGraphStatement('BASE <http://ex/>\nSELECT ?s WHERE { ?s ?p ?o }', 'sparql')).toEqual({ ok: true });
    expect(
      inspectGraphStatement('BASE <http://ex/>\nPREFIX ex: <http://ex/>\nPREFIX rdf: <http://rdf/>\nSELECT ?s WHERE { ?s ex:pop ?o }', 'sparql'),
    ).toEqual({ ok: true });
  });

  it('accepts a default-prefix declaration', () => {
    expect(inspectGraphStatement('PREFIX : <http://ex/>\nSELECT ?s WHERE { ?s :pop ?o }', 'sparql')).toEqual({
      ok: true,
    });
  });

  it('still refuses an update whose head follows no prologue', () => {
    expect(inspectGraphStatement('PREFIX ex: <http://ex/>\nINSERT DATA { ex:a ex:p ex:b }', 'sparql')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: insert',
    });
  });

  it('still refuses a prologue followed by a write head it does not know', () => {
    expect(inspectGraphStatement('PREFIX ex: <http://ex/>\nWITH ex:a DELETE ex:a', 'sparql')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: delete',
    });
  });
});

describe('inspectGraphStatement — predicate-object lists', () => {
  it('accepts the semicolon that separates predicates inside one group', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ex:pop ?o ; ex:label ?l }', 'sparql')).toEqual({ ok: true });
  });

  it('accepts a nested group that repeats the separator', () => {
    expect(
      inspectGraphStatement('SELECT ?s WHERE { { ?s ex:pop ?o ; ex:label ?l } UNION { ?s ex:pop ?o } }', 'sparql'),
    ).toEqual({ ok: true });
  });

  it('accepts a semicolon inside a literal', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ex:label "x ; y" }', 'sparql')).toEqual({ ok: true });
  });

  it('accepts two reads at the top level, because a read plus a read writes nothing', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o }; SELECT ?s WHERE { ?s ?p ?o }', 'sparql')).toEqual({
      ok: true,
    });
    expect(inspectGraphStatement('MATCH (n) RETURN n; MATCH (m) RETURN m', 'cypher')).toEqual({ ok: true });
  });

  it('refuses a write in the second statement', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o }; CLEAR ALL', 'sparql')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: clear',
    });
    expect(inspectGraphStatement('MATCH (n) RETURN n; MATCH (m) SET m.x = 1', 'cypher')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: set',
    });
  });

  it('refuses a second statement whose head it cannot classify', () => {
    expect(inspectGraphStatement('MATCH (n) RETURN n; EXPLAIN MATCH (m) RETURN m', 'cypher')).toEqual({
      ok: false,
      reason: 'unclassified-statement',
    });
  });

  it('accepts a trailing semicolon with nothing after it', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o };', 'sparql')).toEqual({ ok: true });
    expect(inspectGraphStatement('MATCH (n) RETURN n;', 'cypher')).toEqual({ ok: true });
  });
});

describe('inspectGraphStatement — identifier boundaries', () => {
  it('does not read a write word out of a prefixed name', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ex:delete ?o }', 'sparql')).toEqual({ ok: true });
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ex:create ?o }', 'sparql')).toEqual({ ok: true });
    expect(inspectGraphStatement('SELECT ?s WHERE { ex:add ex:set ?o }', 'sparql')).toEqual({ ok: true });
  });

  it('does not read a write word out of a variable', () => {
    expect(inspectGraphStatement('SELECT ?add ?set ?drop WHERE { ?s ?p ?add }', 'sparql')).toEqual({ ok: true });
    expect(inspectGraphStatement('SELECT $delete WHERE { ?s ?p $delete }', 'sparql')).toEqual({ ok: true });
  });

  it('does not read a write word out of an IRI without an authority', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s <urn:delete> ?o }', 'sparql')).toEqual({ ok: true });
    expect(inspectGraphStatement('DESCRIBE <urn:uuid:create>', 'sparql')).toEqual({ ok: true });
  });

  it('does not read a write word out of a property access in Cypher', () => {
    expect(inspectGraphStatement('MATCH (n) WHERE n.set = 1 RETURN n.remove', 'cypher')).toEqual({ ok: true });
    expect(inspectGraphStatement('MATCH (n) RETURN n.order AS ord', 'cypher')).toEqual({ ok: true });
  });

  it('does not read a write word out of a quoted identifier in Cypher', () => {
    expect(inspectGraphStatement('MATCH (n:`Delete`) RETURN n', 'cypher')).toEqual({ ok: true });
  });

  it('still refuses a bare write word in statement position', () => {
    expect(inspectGraphStatement('MATCH (n) SET n.x = 1 RETURN n', 'cypher')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: set',
    });
    expect(inspectGraphStatement('MATCH (n) DETACH DELETE n', 'cypher')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: detach',
    });
  });
});

describe('inspectGraphStatement — comments are per dialect', () => {
  it('treats # as the SPARQL comment marker', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o } # DELETE everything', 'sparql')).toEqual({ ok: true });
  });

  it('treats // as the Cypher comment marker and not as division in SPARQL', () => {
    expect(inspectGraphStatement('MATCH (n) RETURN n // DELETE n', 'cypher')).toEqual({ ok: true });
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o } # // DELETE', 'sparql')).toEqual({ ok: true });
  });

  it('ends a comment at the newline so a following statement is still seen', () => {
    expect(inspectGraphStatement('# note\nDELETE WHERE { ?s ?p ?o }', 'sparql')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: delete',
    });
  });
});

describe('inspectGraphStatement — lexical edges', () => {
  it('treats an unterminated block comment as running to the end', () => {
    // The comment swallows the rest, so what remains is `MATCH (n)` — a read, and the head is
    // there. The engine reports the truncated syntax; the guard does not invent a reason for it.
    expect(inspectGraphStatement('MATCH (n) /* never closed', 'cypher')).toEqual({ ok: true });
    expect(inspectGraphStatement('/* never closed', 'cypher')).toEqual({ ok: false, reason: 'empty-statement' });
  });

  it('reads a triple-quoted literal as one token', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ex:label """a ; DROP""" }', 'sparql')).toEqual({ ok: true });
  });

  it('does not end a literal at an escaped quote', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ex:label "a\\"DELETE" }', 'sparql')).toEqual({ ok: true });
  });

  it('runs an unterminated literal to the end of the text', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ex:label "abc', 'sparql')).toEqual({ ok: true });
  });

  it('reads < as a comparison when no > closes an IRI', () => {
    expect(inspectGraphStatement('MATCH (n) WHERE n.count < 3 RETURN n', 'cypher')).toEqual({ ok: true });
  });

  it('starts an IRI only when the characters are legal in one', () => {
    // `{` and `|` may not appear in an IRIREF, so these `<` are punctuation and the braces nest.
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s <http://ex/{x}> ?o }', 'sparql')).toEqual({ ok: true });
    expect(inspectGraphStatement('DESCRIBE <urn:a|b>', 'sparql')).toEqual({ ok: true });
  });

  it('treats an unterminated < as punctuation', () => {
    // The run reaches the end of the text with no `>` and no illegal character, so there is no IRI.
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s <abc', 'sparql')).toEqual({ ok: true });
  });

  it('reads a bare name with no colon as a word', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?s', 'sparql')).toEqual({ ok: true });
  });

  it('keeps a dot inside a prefixed name local part', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ex:a.b ex:p ?o }', 'sparql')).toEqual({ ok: true });
  });

  it('reads a decimal as one number token', () => {
    expect(inspectGraphStatement('MATCH (n) WHERE n.score > 1.5 RETURN n', 'cypher')).toEqual({ ok: true });
    expect(inspectGraphStatement('MATCH (n) WHERE n.score > 1.55 RETURN n', 'cypher')).toEqual({ ok: true });
    // A trailing dot is the end of a number, not the start of a fraction.
    expect(inspectGraphStatement('MATCH (n) WHERE n.score > 1. RETURN n', 'cypher')).toEqual({ ok: true });
  });

  it('refuses a prefix declaration with nothing after it', () => {
    expect(inspectGraphStatement('PREFIX', 'sparql')).toEqual({ ok: false, reason: 'unclassified-statement' });
  });

  it('refuses a prefix declaration followed by something that is not an IRI', () => {
    expect(inspectGraphStatement('PREFIX ex: WHERE { ?s ?p ?o }', 'sparql')).toEqual({
      ok: false,
      reason: 'unclassified-statement',
    });
  });

  it('consumes a prefixed name after BASE, which the grammar does not allow', () => {
    // The lexer does not re-teach the grammar; it consumes the declaration and reports that the
    // head is missing, which is the actionable fact for a caller.
    expect(inspectGraphStatement('BASE :local', 'sparql')).toEqual({ ok: false, reason: 'unclassified-statement' });
  });

  it('does not rescue a keyword separated from a dot by a space', () => {
    expect(inspectGraphStatement('MATCH (n) RETURN n . set', 'cypher')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: set',
    });
  });
});


// The head and the projection are what the SPARQL adapter needs in order to know the result shape
// and the column set. Both are read by the same lexer as the guard, so a word inside a string or
// an IRI cannot become a column name.
describe('graphStatementHead — the word that decides the result shape', () => {
  it('skips a prologue to reach the head', () => {
    expect(graphStatementHead('PREFIX ex: <http://ex/> SELECT ?s WHERE { ?s ex:p ?o }', 'sparql')).toBe('SELECT');
    expect(graphStatementHead('BASE <http://ex/> CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'sparql')).toBe('CONSTRUCT');
  });

  it('reports the head in upper case whatever the statement used', () => {
    expect(graphStatementHead('construct { ?s ?p ?o } where { ?s ?p ?o }', 'sparql')).toBe('CONSTRUCT');
    expect(graphStatementHead('match (n) return n', 'cypher')).toBe('MATCH');
  });

  it('has no head for an empty text', () => {
    expect(graphStatementHead('   ', 'cypher')).toBeUndefined();
  });
});

describe('sparqlProjection — the columns a SELECT names', () => {
  it('reads the variables in the order the projection names them', () => {
    expect(sparqlProjection('SELECT ?s ?o WHERE { ?s ?p ?o }')).toEqual(['s', 'o']);
  });

  it('reads an aggregate alias as its own column, not the variables inside the expression', () => {
    expect(sparqlProjection('SELECT ?c (COUNT(?s) AS ?n) WHERE { ?s ?p ?c } GROUP BY ?c')).toEqual(['c', 'n']);
  });

  it('honours DISTINCT and REDUCED before the projection', () => {
    expect(sparqlProjection('SELECT DISTINCT ?c WHERE { ?s ?p ?c }')).toEqual(['c']);
    expect(sparqlProjection('SELECT REDUCED ?c WHERE { ?s ?p ?c }')).toEqual(['c']);
  });

  it('reads a projection that follows a prologue', () => {
    expect(sparqlProjection('PREFIX ex: <http://ex/> SELECT ?s WHERE { ?s ex:p ?o }')).toEqual(['s']);
  });

  it('has no named projection for SELECT *', () => {
    expect(sparqlProjection('SELECT * WHERE { ?s ?p ?o }')).toBeUndefined();
  });

  it('has no named projection for a statement that is not a SELECT', () => {
    expect(sparqlProjection('ASK { ?s ?p ?o }')).toBeUndefined();
    expect(sparqlProjection('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }')).toBeUndefined();
    expect(sparqlProjection('MATCH (n) RETURN n')).toBeUndefined();
  });

  it('stops reading when an alias expression is unterminated', () => {
    // Truncated text reaches the adapter only through a caller that built it by hand; the reader
    // returns what it has instead of throwing, and the engine reports the syntax error itself.
    expect(sparqlProjection('SELECT (COUNT(?s) AS ?n')).toBeUndefined();
    expect(sparqlProjection('SELECT ?s ?o')).toEqual(['s', 'o']);
  });
});

// `CALL` is two keywords spelled alike: a subquery that reads, and a procedure call that can write
// and can reach outside the graph. The guard banned the word, so it refused one question in eight
// of the CypherBench corpus — and it did so *before* the engine, which made the refusal look like a
// property of the engine. These three cases pin the split.
describe('inspectGraphStatement — the two meanings of CALL', () => {
  it('accepts a CALL subquery, which reads', () => {
    expect(inspectGraphStatement(
      'MATCH (n:Player) CALL { WITH n MATCH (n)-[:playsFor]->(t) RETURN t } RETURN t.name',
      'cypher',
    )).toEqual({ ok: true });
  });

  it('refuses a procedure call, which can write and can reach outside the graph', () => {
    expect(inspectGraphStatement('CALL db.labels()', 'cypher')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: call',
    });
    expect(inspectGraphStatement('CALL apoc.periodic.iterate("MATCH (n) RETURN n", "DETACH DELETE n", {})', 'cypher'))
      .toMatchObject({ ok: false, reason: 'banned-keyword' });
  });

  it('still refuses a write inside a CALL subquery', () => {
    expect(inspectGraphStatement('CALL { CREATE (n:Person) } RETURN n', 'cypher'))
      .toMatchObject({ ok: false, reason: 'banned-keyword', detail: 'banned word: create' });
  });
});
