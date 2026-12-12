/**
 * Which predicates a query used, and what the ones the other side used were for.
 *
 * The `values-differ` bucket holds 64 questions and the previous round could only say that 58 of
 * them "traverse a different predicate set". That is a description of the diff, not a mechanism: an
 * answer that dropped a constraint the question stated and an answer that picked a different
 * property for the same noun need opposite fixes, and a round that spends ¥2 on one of them without
 * knowing which population it is buying is the mistake round 343 caught before it was paid for.
 *
 * So the contract here is narrow and countable: the set of predicates in a query, compared as sets,
 * and — for a predicate only the gold has — the shape of the triple that used it. Everything else
 * this module deliberately does not decide.
 *
 * ## Why the tests read the two spellings of one property as equal
 *
 * The corpus writes `:singer\#name`; a model writes `<http://valuenet/ontop/singer#name>`. Those are
 * the same predicate, and a comparison that missed it would report every answer as a total
 * disagreement — the census would then be a count of spelling habits rather than of property
 * choices. Both spellings appear below beside each other for that reason.
 */
import { describe, expect, it } from 'vitest';
import {
  censusOf,
  describeValues,
  keyOf,
  predicateKeysOf,
  statedInQuestion,
  triplesOf,
  valueGapOf,
  type GapCensus,
} from '../eval/text2sparql/values.js';

describe('triplesOf', () => {
  it('reads subject, predicate and object out of a group pattern', () => {
    const triples = triplesOf('SELECT ?name WHERE { ?s :singer\\#name ?name }');
    expect(triples).toHaveLength(1);
    expect(triples[0]?.object).toEqual({ kind: 'var', name: 'name' });
    expect(triples[0]?.path).toBe(false);
  });

  it('reads `a` as the class predicate rather than as a name', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s a :singer }')]).toEqual(['rdf:type']);
  });

  it('repeats a predicate for every object after a comma', () => {
    const triples = triplesOf('SELECT * WHERE { ?s :p ?x , ?y }');
    expect(triples.map((triple) => triple.object)).toEqual([
      { kind: 'var', name: 'x' },
      { kind: 'var', name: 'y' },
    ]);
  });

  it('repeats the subject for a predicate after a semicolon', () => {
    const triples = triplesOf('SELECT * WHERE { ?s :p ?x ; :q ?y }');
    expect(triples).toHaveLength(2);
    expect(triples[1]?.subject).toEqual({ kind: 'var', name: 's' });
  });

  it('does not read the property after a trailing semicolon as a subject', () => {
    // `?s :p ?x ; }` is a legal trailing separator, and a parser that treated the `}` as a term
    // would invent a triple whose object is a brace.
    expect(triplesOf('SELECT * WHERE { ?s :p ?x ; }')).toHaveLength(1);
  });

  it('marks a property path and counts every name in it', () => {
    const triples = triplesOf('SELECT * WHERE { ?s :a/:b ?x }');
    expect(triples[0]?.path).toBe(true);
    expect([...predicateKeysOf('SELECT * WHERE { ?s :a/:b ?x }')].sort()).toEqual(['a', 'b']);
  });

  it('reads an inverse path as the same predicate', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s ^:a ?x }')]).toEqual(['a']);
  });

  it('reads a cardinality marker as a path, not as a variable', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :a* ?x }')]).toEqual(['a']);
  });

  it('finds the triples inside an OPTIONAL and a nested group', () => {
    expect([...predicateKeysOf('SELECT * WHERE { OPTIONAL { ?s :a ?x } { ?s :b ?y } }')].sort())
      .toEqual(['a', 'b']);
  });

  it('finds the triples of a UNION', () => {
    expect([...predicateKeysOf('SELECT * WHERE { { ?s :a ?x } UNION { ?s :b ?x } }')].sort())
      .toEqual(['a', 'b']);
  });

  it('does not read a filter’s comparison as a triple', () => {
    // `FILTER(?a = ?b)` is two variables and an equals sign. A walk that ignored the keyword would
    // read `?a` as a subject and then take `=` for a predicate.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?a . FILTER(?a = ?b) }')]).toEqual(['p']);
  });

  it('skips a BIND, a VALUES block and a subquery', () => {
    const query = 'SELECT * WHERE { ?s :p ?a . BIND(1 AS ?b) VALUES ?a { 1 2 } '
      + '{ SELECT ?s WHERE { ?s :q ?z } } }';
    expect([...predicateKeysOf(query)].sort()).toEqual(['p', 'q']);
  });

  it('reads a literal with a space and an escaped quote as one object', () => {
    const triples = triplesOf('SELECT * WHERE { ?s :name "a \\"b\\" c" }');
    expect(triples[0]?.object).toEqual({ kind: 'literal', text: 'a "b" c', quoted: true });
  });

  it('ignores a comment, and keeps a `\\#` that is part of a name', () => {
    const query = 'SELECT * WHERE { ?s :has_pet\\#ref-petid ?x } # ?s :wrong ?y';
    expect([...predicateKeysOf(query)]).toEqual(['has_pet#ref-petid']);
  });

  it('stops a name at an unescaped `#`, which takes the rest of the line with it', () => {
    // The archive's most expensive defect: `:has_pet#ref-petid` reads as `:has_pet` and a comment,
    // and the comment swallows the object — so the pattern is not a triple at all and this census
    // sees nothing. That is the right answer as well as the true one: the statement does not run, and
    // an answer that does not run is counted in its own bucket rather than as a plan with a property
    // the gold also used. The escaped spelling is the one that produces a triple.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :has_pet#ref-petid ?x }')]).toEqual([]);
    expect([...predicateKeysOf('SELECT * WHERE { ?s :has_pet\\#ref-petid ?x }')]).toEqual(['has_pet#ref-petid']);
  });

  it('reads nothing out of a statement with no group pattern', () => {
    expect(triplesOf('SELECT ?x')).toEqual([]);
  });

  it('skips what it does not recognise instead of throwing', () => {
    // Model output is arbitrary and a census that threw on one malformed answer would produce no
    // table at all — the same choice `bucketOf` made for a graph that will not load.
    expect(() => triplesOf('??? {{{ :x }')).not.toThrow();
  });
});

describe('triplesOf — the shapes model output actually has', () => {
  it('reads a dot inside a local name, and stops at the dot that ends a statement', () => {
    // `:a.b` is one name and `?o .` is a full stop. The grammar decides by what follows the dot,
    // and a reader that always stopped would split a legal name; one that never stopped would read
    // the statement terminator into the object.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :a.b ?o . }')]).toEqual(['a.b']);
  });

  it('reads a literal that was never closed, rather than losing the rest of the line', () => {
    const triples = triplesOf('SELECT * WHERE { ?s :p "abc }');
    expect(triples[0]?.object).toEqual({ kind: 'literal', text: 'abc }', quoted: true });
  });

  it('reads an IRI that was never closed, on the same rule', () => {
    const triples = triplesOf('SELECT * WHERE { ?s :p <http://example.org/x');
    expect(triples[0]?.object).toEqual({ kind: 'iri', iri: 'http://example.org/x' });
  });

  it('reads a negative number as a literal', () => {
    expect(triplesOf('SELECT * WHERE { ?s :p -5 }')[0]?.object).toEqual({ kind: 'literal', text: '-5', quoted: false });
  });

  it('skips a blank-node property list whole, and still reads the triple around it', () => {
    // The list's own triples are not counted — see the note at the top of the module — but the node
    // has to be an object, or the enclosing triple would disappear with it.
    const triples = triplesOf('SELECT * WHERE { ?s :p [ :q ?x ] . ?s :r ?y }');
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p [ :q ?x ] . ?s :r ?y }')]).toEqual(['p', 'r']);
    expect(triples[0]?.object).toEqual({ kind: 'var', name: '_:blank' });
  });

  it('skips a collection in object position without inventing a triple', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ( 1 2 ) }')]).toEqual([]);
  });

  it('says nothing about a triple written with a variable predicate', () => {
    // `?s ?p ?o` names no predicate, and a census that reported the variable would compare two
    // answers by a name neither of them chose.
    expect([...predicateKeysOf('SELECT * WHERE { ?s ?p ?o }')]).toEqual([]);
  });

  it('reads the triples inside FILTER EXISTS, and inside FILTER NOT EXISTS', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x FILTER EXISTS { ?s :q ?y } }')]).toEqual(['p', 'q']);
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x FILTER NOT EXISTS { ?s :q ?y } }')]).toEqual(['p', 'q']);
  });

  it('steps over a filter that is neither parenthesised nor an EXISTS', () => {
    // A truncated statement can end in the keyword. One token of progress is what keeps the walk
    // from spinning, and the assertion is that the walk terminates with what it had.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x FILTER ?x }')]).toEqual(['p']);
  });

  it('steps over a VALUES block written as a tuple list', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x VALUES (?x ?y) { (1 2) } }')]).toEqual(['p']);
  });

  it('steps over a VALUES that names nothing', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x VALUES }')]).toEqual(['p']);
  });

  it('steps over a BIND that has no parentheses', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x BIND }')]).toEqual(['p']);
  });

  it('reads a graph-scoped pattern for both GRAPH and SERVICE', () => {
    expect([...predicateKeysOf('SELECT * WHERE { GRAPH ?g { ?s :q ?y } }')]).toEqual(['q']);
    expect([...predicateKeysOf('SELECT * WHERE { SERVICE <http://x> { ?s :q ?y } }')]).toEqual(['q']);
  });

  it('stops a path at an operator with no name after it', () => {
    // `:a/` followed by a variable: the path has one name and states no second one, and the triple
    // is still a triple. A walk that kept consuming would read the object as the second name.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :a/ ?x }')]).toEqual(['a']);
    // With nothing after it at all there is no object, so there is no triple — the same answer the
    // census gives a statement truncated by an unescaped `#`.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :a/ }')]).toEqual([]);
  });

  it('reads a path whose names are joined by a caret after a name', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :a^:b ?x }')].sort()).toEqual(['a', 'b']);
  });

  it('reads a name that ends at a full stop as the name, and then has no object', () => {
    // `:a. ?x` is a name that stops at the dot and a statement that ends there: the dot is not part
    // of the name because nothing name-like follows it. Nothing is counted, because a predicate with
    // no object is not a triple.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :a. ?x }')]).toEqual([]);
  });

  it('reads a comment that runs to the end of the file, and one that ends at a newline', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x } # trailing, no newline')]).toEqual(['p']);
    // The newline arm matters for the same reason: a comment on a line of its own is how a truncated
    // generation sometimes ends, and the walk has to resume after it rather than swallow the query.
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x } # trailing\n# and another')]).toEqual(['p']);
  });

  it('reads a statement that stops right after its subject', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s')]).toEqual([]);
  });

  it('reads a statement that stops right after a semicolon', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?x ;')]).toEqual(['p']);
  });

  it('leaves a declared namespace outside the benchmark alone, in a prefixed name', () => {
    expect([...predicateKeysOf('PREFIX x: <http://example.org/> SELECT * WHERE { ?s x:p ?o }')])
      .toEqual(['http://example.org/p']);
  });

  it('reads a subject that is an IRI, not only a variable', () => {
    expect([...predicateKeysOf('SELECT * WHERE { <http://example.org/s> :p ?x }')]).toEqual(['p']);
  });

});

describe('keyOf', () => {
  const prefixes = new Map([['', 'http://valuenet/ontop/'], ['x', 'http://example.org/']]);

  it('strips the benchmark’s own base, which is how two spellings become one key', () => {
    expect(keyOf({ kind: 'iri', iri: 'http://valuenet/ontop/singer#name' }, prefixes)).toBe('singer#name');
  });

  it('leaves a namespace outside the base as it is', () => {
    expect(keyOf({ kind: 'iri', iri: 'http://example.org/p' }, prefixes)).toBe('http://example.org/p');
    expect(keyOf({ kind: 'prefixed', prefix: 'x', local: 'p' }, prefixes)).toBe('http://example.org/p');
  });

  it('resolves a prefix inside the base to the same key as the local spelling', () => {
    expect(keyOf({ kind: 'prefixed', prefix: 's', local: 'name' }, new Map([['s', 'http://valuenet/ontop/singer#']])))
      .toBe('singer#name');
  });

  it('keeps an undeclared prefix as spelled, and says nothing about a variable', () => {
    expect(keyOf({ kind: 'prefixed', prefix: 'y', local: 'p' }, prefixes)).toBe('y:p');
    expect(keyOf({ kind: 'var', name: 'v' }, prefixes)).toBeUndefined();
    expect(keyOf({ kind: 'literal', text: '1', quoted: false }, prefixes)).toBeUndefined();
  });
});

describe('predicateKeysOf', () => {
  it('reads the two spellings of one property as the same predicate', () => {
    const short = predicateKeysOf('SELECT * WHERE { ?s :singer\\#name ?n }');
    const long = predicateKeysOf('SELECT * WHERE { ?s <http://valuenet/ontop/singer#name> ?n }');
    expect([...short]).toEqual([...long]);
  });

  it('resolves a declared prefix to the same key as the base-relative spelling', () => {
    const declared = predicateKeysOf('PREFIX s: <http://valuenet/ontop/singer#> SELECT * WHERE { ?x s:name ?n }');
    expect([...declared]).toEqual(['singer#name']);
  });

  it('leaves a namespace outside the benchmark’s base alone', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s <http://example.org/p> ?n }')])
      .toEqual(['http://example.org/p']);
  });

  it('compares an undeclared prefix by its spelling rather than guessing a namespace', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s c:name ?n }')]).toEqual(['c:name']);
  });

  it('drops one predicate that a query uses twice', () => {
    expect([...predicateKeysOf('SELECT * WHERE { ?s :p ?a . ?s :p ?b }')]).toEqual(['p']);
  });
});

describe('valueGapOf', () => {
  const question = 'How many concerts occurred in 2014 or 2015?';

  it('says equal when the two sides use the same predicates', () => {
    const gap = valueGapOf(
      'SELECT ?x WHERE { ?c a <http://valuenet/ontop/concert> ; <http://valuenet/ontop/concert#year> ?x }',
      'SELECT ?x WHERE { ?c a :concert . ?c :concert\\#year ?x }',
      question,
    );
    expect(gap.kind).toBe('equal');
    expect(gap.missing).toEqual([]);
    expect(gap.extra).toEqual([]);
  });

  it('says subset when the answer dropped a predicate and names what it dropped', () => {
    const gap = valueGapOf(
      'SELECT ?x WHERE { ?c a :concert . ?c :concert\\#year ?x }',
      'SELECT ?x WHERE { ?c a :concert . ?c :concert\\#year ?x . ?c :concert\\#venue ?v }',
      question,
    );
    expect(gap.kind).toBe('subset');
    expect(gap.missing).toEqual(['concert#venue']);
  });

  it('says superset when the answer added a predicate', () => {
    const gap = valueGapOf(
      'SELECT ?x WHERE { ?c a :concert . ?c :concert\\#year ?x . ?c :concert\\#venue ?v }',
      'SELECT ?x WHERE { ?c a :concert . ?c :concert\\#year ?x }',
      question,
    );
    expect(gap.kind).toBe('superset');
    expect(gap.extra).toEqual(['concert#venue']);
  });

  it('says mixed when the answer substituted one property for another', () => {
    const gap = valueGapOf(
      'SELECT ?n WHERE { ?s :singer\\#name ?n }',
      'SELECT ?n WHERE { ?s :singer\\#song_name ?n }',
      'Show the song name of every singer.',
    );
    expect(gap.kind).toBe('mixed');
    expect(gap.substituted).toEqual(['singer#name']);
  });

  it('calls a missing class a class, not a join', () => {
    const gap = valueGapOf(
      'SELECT ?x WHERE { ?c :concert\\#year ?x }',
      'SELECT ?x WHERE { ?c a :concert . ?c :concert\\#year ?x }',
      question,
    );
    expect(gap.shapes).toEqual([{ predicate: 'rdf:type', shape: 'class' }]);
  });

  it('calls a missing literal a literal and says whether the question stated it', () => {
    // The literal has to be the object of a predicate the answer does *not* use: a filter on a
    // predicate both sides use is invisible here by construction, and that blind spot is printed as
    // the `equal` row of the failing bucket rather than hidden.
    const gap = valueGapOf(
      'SELECT ?x WHERE { ?c :concert\\#year ?x }',
      'SELECT ?x WHERE { ?c :concert\\#year ?x . ?c :concert\\#venue "Woodstock" }',
      'How many concerts at Woodstock occurred in 2014 or 2015?',
    );
    expect(gap.shapes).toEqual([
      { predicate: 'concert#venue', shape: 'literal', literal: 'Woodstock', stated: true },
    ]);
  });

  it('says a literal the question never mentions was not stated', () => {
    const gap = valueGapOf(
      'SELECT ?x WHERE { ?c :concert\\#year ?x }',
      'SELECT ?x WHERE { ?c :concert\\#year ?x . ?c :concert\\#venue "1970" }',
      question,
    );
    expect(gap.shapes[0]?.stated).toBe(false);
  });

  it('calls a missing hop a join', () => {
    const gap = valueGapOf(
      'SELECT ?m WHERE { ?c :car_makers\\#maker ?m }',
      'SELECT ?m WHERE { ?c :model_list\\#ref-maker ?x . ?x :car_makers\\#maker ?m . ?c :car_makers\\#maker ?m }',
      'Show the makers.',
    );
    expect(gap.shapes).toEqual([{ predicate: 'model_list#ref-maker', shape: 'join' }]);
  });

  it('says nothing about shapes when the gold uses a path and the answer a name', () => {
    const gap = valueGapOf(
      'SELECT ?x WHERE { ?s :a ?x }',
      'SELECT ?x WHERE { ?s :b/:c ?x }',
      'Show it.',
    );
    expect(gap.kind).toBe('mixed');
    expect(gap.shapes.map((shape) => shape.shape)).toEqual(['path', 'path']);
  });

  it('treats two statements with no predicates as equal rather than as a disagreement', () => {
    // `ASK { }` and a truncated answer both produce no triples. Calling that `subset` would report
    // the empty set as a constraint the answer dropped.
    const gap = valueGapOf('SELECT ?x WHERE { }', 'ASK { }', 'anything');
    expect(gap.kind).toBe('equal');
  });
});

describe('statedInQuestion', () => {
  it('finds a word regardless of case', () => {
    expect(statedInQuestion('volvo', 'What is the average for all Volvos?')).toBe(true);
  });

  it('finds a number only as a number, so 8 is not found inside 1974', () => {
    expect(statedInQuestion('1974', 'What is the weight of the car from 1974?')).toBe(true);
    expect(statedInQuestion('8', 'What is the weight of the car from 1974?')).toBe(false);
  });

  it('does not treat a digit as a word inside a longer token', () => {
    expect(statedInQuestion('8', 'the car with 8 cylinders')).toBe(true);
    expect(statedInQuestion('8', 'the car with 18 cylinders')).toBe(false);
  });

  it('matches a value written with a separator the question writes as a space', () => {
    expect(statedInQuestion('Los_Angeles', 'the city of Los Angeles')).toBe(true);
  });

  it('says no to a value with no characters in it', () => {
    // An empty literal is a statement about nothing; matching it would make every question state it.
    expect(statedInQuestion('  ', 'anything at all')).toBe(false);
  });
});

describe('censusOf', () => {
  it('counts the relations of the correct answers and the shapes of the failures separately', () => {
    const census = censusOf([
      { bucket: 'equal', gap: valueGapOf('SELECT ?x WHERE { ?s :a ?x }', 'SELECT ?x WHERE { ?s :a ?x }', 'q') },
      {
        bucket: 'values-differ',
        gap: valueGapOf(
          'SELECT ?x WHERE { ?s :a ?x }',
          'SELECT ?x WHERE { ?s :a ?x . ?s :b "2014" }',
          'the 2014 ones',
        ),
      },
    ]);
    expect(census.correct.equal).toBe(1);
    expect(census.failing.relations.subset).toBe(1);
    expect(census.failing.missing.literal).toBe(1);
    expect(census.failing.literals).toEqual({ stated: 1, unstated: 0 });
  });

  it('counts a substituted predicate only where nothing was dropped', () => {
    const census = censusOf([
      {
        bucket: 'values-differ',
        gap: valueGapOf('SELECT ?x WHERE { ?s :a ?x }', 'SELECT ?x WHERE { ?s :b ?x }', 'q'),
      },
    ]);
    expect(census.failing.substituted).toBe(1);
    expect(census.failing.relations.mixed).toBe(1);
  });

  it('counts a literal the question never stated in the other half of the split', () => {
    const census = censusOf([
      {
        bucket: 'values-differ',
        gap: valueGapOf(
          'SELECT ?x WHERE { ?s :a ?x }',
          'SELECT ?x WHERE { ?s :a ?x . ?s :b "1970" }',
          'the 2014 ones',
        ),
      },
    ]);
    expect(census.failing.literals).toEqual({ stated: 0, unstated: 1 });
  });

  it('ignores a question that is in neither of the two buckets', () => {
    const census = censusOf([
      { bucket: 'row-count-differs', gap: valueGapOf('SELECT ?x WHERE { ?s :a ?x }', 'SELECT ?x WHERE { ?s :b ?x }', 'q') },
    ]);
    expect(census.correct).toEqual({ equal: 0, subset: 0, superset: 0, mixed: 0 });
    expect(census.failing.relations.mixed).toBe(0);
  });
});

describe('describeValues', () => {
  it('prints the base rate beside the failures, because the decision needs both', () => {
    const census: GapCensus = {
      correct: { equal: 600, subset: 12, superset: 4, mixed: 14 },
      failing: {
        relations: { equal: 4, subset: 9, superset: 2, mixed: 49 },
        missing: { class: 3, literal: 4, join: 6, path: 1 },
        literals: { stated: 3, unstated: 1 },
        substituted: 51,
      },
    };
    const lines = describeValues(census).join('\n');
    expect(lines).toContain('12 correct answers drop a predicate');
    expect(lines).toContain('51 substituted');
  });

  it('prints one line even when nothing was counted', () => {
    const census: GapCensus = {
      correct: { equal: 0, subset: 0, superset: 0, mixed: 0 },
      failing: {
        relations: { equal: 0, subset: 0, superset: 0, mixed: 0 },
        missing: { class: 0, literal: 0, join: 0, path: 0 },
        literals: { stated: 0, unstated: 0 },
        substituted: 0,
      },
    };
    expect(describeValues(census)).toHaveLength(2);
  });
});
