/**
 * The grouping clause: where it goes, and the four statements it refuses.
 *
 * Every case here is a statement shape the archive produced or a shape whose misreading would turn a
 * rewrite into a different query: a literal holding a brace, an IRI holding a `#`, a comment holding
 * a `}`, an escaped separator inside a prefixed name, and a solution modifier that has to stay after
 * the clause. The refusal cases are as load-bearing as the rewrites — a rule that rewrote everything
 * could not be measured, and a rule that rewrote a statement it could not read would return rows the
 * original never returned.
 */
import { describe, expect, it } from 'vitest';
import { regroupByAggregate } from '../src/sparql-group.js';

/** The measured shape from Spider4SPARQL: aggregation, no clause, and a `\#` in a prefixed name. */
const MEASURED =
  'PREFIX : <http://valuenet/ontop/> SELECT ?country (COUNT(?singer) AS ?count) WHERE { '
  + '?singer a :singer . ?singer :singer\\#country ?country . }';

describe('regroupByAggregate', () => {
  it('adds the clause over the plain projected variables, byte for byte where the archive put it', () => {
    expect(regroupByAggregate(MEASURED)).toEqual({
      query: `${MEASURED} GROUP BY ?country`,
      keys: ['country'],
    });
  });

  it('takes every plain variable and no aggregated one', () => {
    const broken = 'SELECT ?a ?b (COUNT(DISTINCT ?x) AS ?n) (SUM(?y) AS ?s) WHERE { ?a ?p ?b }';
    expect(regroupByAggregate(broken)).toEqual({
      query: 'SELECT ?a ?b (COUNT(DISTINCT ?x) AS ?n) (SUM(?y) AS ?s) WHERE { ?a ?p ?b } GROUP BY ?a ?b',
      keys: ['a', 'b'],
    });
  });

  it('does not group by DISTINCT, which is a projection modifier rather than a column', () => {
    expect(regroupByAggregate('SELECT DISTINCT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y }')?.keys).toEqual(['a']);
  });

  it('writes `?` for a `$` variable, because the two spell the same one', () => {
    expect(regroupByAggregate('SELECT $team (COUNT( *) AS ?n) WHERE { $team ?p ?y }')).toEqual({
      query: 'SELECT $team (COUNT( *) AS ?n) WHERE { $team ?p ?y } GROUP BY ?team',
      keys: ['team'],
    });
  });

  it('puts the clause before a solution modifier, where the grammar allows it', () => {
    // `… } ORDER BY ?a GROUP BY ?a` is not a query: the clause ends the solution modifiers, it does
    // not begin them. This is the one placement the benchmark's reader never exercised, because it
    // cut a trailing `ORDER BY` before the patch ran.
    const broken = 'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y } ORDER BY ?a LIMIT 5';
    expect(regroupByAggregate(broken)?.query).toBe(
      'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y } GROUP BY ?a ORDER BY ?a LIMIT 5',
    );
  });

  it('leaves a query with no aggregate alone: an unbound variable there is another mistake', () => {
    expect(regroupByAggregate('SELECT ?a WHERE { ?b ?p ?c }')).toBeUndefined();
  });

  it('leaves a query that already groups alone, wherever the clause sits', () => {
    expect(regroupByAggregate('SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y } GROUP BY ?a')).toBeUndefined();
    expect(regroupByAggregate('SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y } group  by ?a')).toBeUndefined();
  });

  it('leaves a query with no plain variable alone: `GROUP BY` needs something to group', () => {
    expect(regroupByAggregate('SELECT (COUNT( *) AS ?n) WHERE { ?a ?p ?y }')).toBeUndefined();
  });

  it('leaves a statement that is not a SELECT alone', () => {
    expect(regroupByAggregate('ASK { ?a ?p ?y }')).toBeUndefined();
    expect(regroupByAggregate('CONSTRUCT { ?a ?p ?y } WHERE { ?a ?p ?y }')).toBeUndefined();
    expect(regroupByAggregate('')).toBeUndefined();
  });

  it('leaves a query with no group pattern alone', () => {
    expect(regroupByAggregate('SELECT ?a (COUNT( *) AS ?n)')).toBeUndefined();
  });

  it('refuses a projection with no separator, because its tokens are not then variables', () => {
    // `?a(COUNT(…))WHERE` is one token: the grammar requires the separation, so this is not the error
    // the rule fixes, and saying so is better than grouping on a name invented from a broken token.
    expect(regroupByAggregate('SELECT ?a(COUNT( *) AS ?n)WHERE { ?a ?p ?y }')).toBeUndefined();
  });

  it('refuses SELECT * beside an aggregate: its keys are only known after execution', () => {
    expect(regroupByAggregate('SELECT * (COUNT( *) AS ?n) WHERE { ?a ?p ?y }')).toBeUndefined();
  });

  it('does not confuse a subquery inside the group with the projection', () => {
    const broken = 'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y . { SELECT ?z WHERE { ?z ?q ?w } } }';
    expect(regroupByAggregate(broken)?.query).toBe(
      'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y . { SELECT ?z WHERE { ?z ?q ?w } } } GROUP BY ?a',
    );
  });

  it('does not mistake a subquery\'s grouping for the statement\'s own', () => {
    // The inner clause is at depth one: it groups the subquery's projection, not the statement's, and
    // reading it as "already grouped" would leave the outer aggregate unrunnable.
    const broken = 'SELECT ?a (COUNT( *) AS ?n) WHERE { { SELECT ?a (COUNT( *) AS ?m) WHERE { ?a ?p ?y } GROUP BY ?a } }';
    expect(regroupByAggregate(broken)?.query).toBe(
      'SELECT ?a (COUNT( *) AS ?n) WHERE { { SELECT ?a (COUNT( *) AS ?m) WHERE { ?a ?p ?y } GROUP BY ?a } } GROUP BY ?a',
    );
  });

  it('reads the group pattern from a prologue-free query, and from one that omits WHERE', () => {
    expect(regroupByAggregate('SELECT ?a (COUNT( *) AS ?n) { ?a ?p ?y }')?.query).toBe(
      'SELECT ?a (COUNT( *) AS ?n) { ?a ?p ?y } GROUP BY ?a',
    );
  });

  it('does not read a brace or a clause out of a literal', () => {
    const broken = 'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a :name "a } GROUP BY ?z" }';
    expect(regroupByAggregate(broken)?.query).toBe(
      'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a :name "a } GROUP BY ?z" } GROUP BY ?a',
    );
  });

  it('does not read a comment out of an IRI, and does not read a comment as a brace', () => {
    const withIri = 'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a <http://ex/a#b{c}> ?y }';
    expect(regroupByAggregate(withIri)?.keys).toEqual(['a']);
    const withComment = 'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y # a } in a comment\n }';
    expect(regroupByAggregate(withComment)?.query).toBe(
      'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y # a } in a comment\n } GROUP BY ?a',
    );
  });

  it('does not read a string’s triple quotes as three literals', () => {
    const broken = 'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a :note """x } y""" }';
    expect(regroupByAggregate(broken)?.query).toBe(
      'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a :note """x } y""" } GROUP BY ?a',
    );
  });

  it('refuses a statement whose literal never ends, because its group never closes either', () => {
    expect(regroupByAggregate('SELECT ?a (COUNT( *) AS ?n) WHERE { ?a :note "open')).toBeUndefined();
  });

  it('leaves a statement alone when something other than a prologue precedes SELECT', () => {
    expect(regroupByAggregate('WITH ?x SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y }')).toBeUndefined();
  });
});
