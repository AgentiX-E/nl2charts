/**
 * The validator, tested on the four ways a query can name something the graph does not have.
 *
 * The ontology fixtures are hand-built rather than read from the archive, because the point is the
 * reader's contract — which spellings it resolves, which it leaves alone, and when it decides that its
 * own knowledge is too thin to correct anything. The archive itself is exercised in
 * `text2sparql-ontology.test.ts`; here the input is small enough that the expected answer is countable.
 */
import { describe, expect, it } from 'vitest';
import {
  checkQuery,
  complaintOf,
  describeValidation,
  distance,
  nearest,
  validateAnswers,
} from '../eval/text2sparql/validator.js';
import type { Ontology } from '../eval/text2sparql/ontology.js';

function ontology(overrides: Partial<Ontology> = {}): Ontology {
  return {
    classes: [
      { name: 'singer', instances: 2 },
      { name: 'concert', instances: 2 },
      { name: 'singer_in_concert', instances: 1 },
    ],
    properties: [
      { owner: 'singer', name: 'name', kind: 'data', values: ['Alice', 'Bob'], distinct: 2 },
      { owner: 'singer', name: 'age', kind: 'data', values: ['20'], distinct: 1 },
      { owner: 'singer_in_concert', name: 'ref-concert_id', kind: 'object', target: 'concert', values: [], distinct: 1 },
      { owner: 'concert', name: 'concert_name', kind: 'data', values: ['x'], distinct: 1 },
    ],
    truncated: false,
    unparsed: 0,
    ...overrides,
  };
}

describe('distance', () => {
  it('counts edits, and stops counting once the bound is passed', () => {
    expect(distance('singer', 'singer', 3)).toBe(0);
    expect(distance('singer', 'singers', 3)).toBe(1);
    expect(distance('singer', 'siner', 3)).toBe(1);
    expect(distance('singer', 'singerr', 3)).toBe(1);
    // Past the bound and past it by a lot are the same answer: the caller only asks "close enough".
    expect(distance('singer', 'orchestra', 3)).toBe(4);
    expect(distance('a', 'a very long name', 3)).toBe(4);
  });
});

describe('nearest', () => {
  it('names a spelling that is close, and stays quiet about one that is not', () => {
    expect(nearest('singer#nme', ['singer#name', 'singer#age'])).toBe('singer#name');
    expect(nearest('singer#name', ['singer#name'])).toBe('singer#name');
    expect(nearest('flights#join-airlin', ['flights#join-airline'])).toBe('flights#join-airline');
    expect(nearest('completely-different', ['singer#name'])).toBeUndefined();
    // The archive's actual mismatch is not a typo and this function does not pretend otherwise:
    // `airlines#ref-uid` against `flights#join-airline` is five edits from `airlines#uid` and eleven
    // from the predicate the graph really holds. A distance is a spelling hypothesis; the sentence
    // does the work for everything else, by sending the model back to the description.
    expect(nearest('airlines#ref-uid', ['flights#join-airline', 'airlines#uid'])).toBeUndefined();
  });

  it('breaks a tie by name, so two repairs of one query send the same request', () => {
    // `singer#n` is one edit from both `singer#a` and `singer#b`; the cache key is the request, and a
    // request that depended on array order would make the second run a miss.
    expect(nearest('singer#nam', ['singer#naa', 'singer#nbb'])).toBe('singer#naa');
  });
});

describe('checkQuery', () => {
  it('accepts a query that names only what the graph holds', () => {
    const query = 'select ?n where { ?s a :singer . ?s :singer\\#name ?n . }';
    expect(checkQuery(query, ontology())).toEqual([]);
  });

  it('flags a predicate whose owner is wrong, and names the near miss', () => {
    const query = 'select ?n where { ?s a :singer . ?s :singers\\#name ?n . }';
    expect(checkQuery(query, ontology())).toContainEqual({
      kind: 'predicate',
      written: 'singers#name',
      suggestion: 'singer#name',
    });
  });

  it('flags a class the graph does not have', () => {
    const query = 'select ?s where { ?s a :singers . }';
    expect(checkQuery(query, ontology())).toEqual([
      { kind: 'class', written: 'singers', suggestion: 'singer' },
    ]);
  });

  it('reads the full IRI spelling the archive uses as well as the prefixed one', () => {
    const query = 'select ?n where { ?s <http://valuenet/ontop/singer#namen> ?n . }';
    expect(checkQuery(query, ontology())).toEqual([
      { kind: 'predicate', written: 'singer#namen', suggestion: 'singer#name' },
    ]);
  });

  it('reads a type written with rdf:type rather than a', () => {
    const query = 'select ?s where { ?s rdf:type :singers . }';
    expect(checkQuery(query, ontology())).toEqual([
      { kind: 'class', written: 'singers', suggestion: 'singer' },
    ]);
  });

  it('leaves a term under another prefix alone, because an unknown prefix is not evidence', () => {
    // `x:singer#name` is not this namespace's spelling of anything. Flagging it would repair a query
    // toward a namespace the archive does not use, and the engine would refuse the repair.
    const query = 'PREFIX x: <http://example.org/> select ?n where { ?s x:singer#name ?n . }';
    expect(checkQuery(query, ontology())).toEqual([]);
  });

  it('does not read a word ending in "a" as a type', () => {
    const query = 'select ?s where { ?s :singer\\#name ?santa . }';
    expect(checkQuery(query, ontology())).toEqual([]);
  });

  it('flags several terms once each, in a stable order', () => {
    const query = 'select ?n where { ?s a :singers ; :singers\\#name ?n ; :singers\\#age ?a . }';
    const findings = checkQuery(query, ontology());
    expect(findings.map((finding) => finding.written)).toEqual(['singers#age', 'singers#name', 'singers']);
  });

  it('reports nothing for a query with no terms of ours', () => {
    expect(checkQuery('select ?s where { ?s ?p ?o }', ontology())).toEqual([]);
  });
});

describe('checkQuery on a graph that holds nothing', () => {
  it('reports nothing when the ontology has no classes and no properties', () => {
    // `orchestra.ttl` in this archive is zero bytes. Every term a query writes is then "not in the
    // graph", and a validator that said so would flag all 40 answers on that graph and repair them
    // toward an empty schema — turning a question whose gold returns nothing into a guaranteed
    // nothing. An empty ontology is not a schema the query is wrong about; it is the absence of one.
    const empty: Ontology = { classes: [], properties: [], truncated: false, unparsed: 0 };
    expect(checkQuery('select ?n where { ?s a :singers . ?s :singers\\#name ?n . }', empty)).toEqual([]);
  });

  it('still reports a class the graph lacks when the graph has something', () => {
    // The guard is about having nothing to compare against, not about being small: one class is
    // enough to say that another one is not there.
    const thin: Ontology = {
      classes: [{ name: 'players', instances: 10 }],
      properties: [],
      truncated: false,
      unparsed: 0,
    };
    // No suggestion: `singers` and `players` are not spellings of each other, and a four-edit
    // "near miss" is a different table rather than a typo.
    expect(checkQuery('select ?s where { ?s a :singers . }', thin)).toEqual([
      { kind: 'class', written: 'singers' },
    ]);
  });
});

describe('complaintOf', () => {
  it('says nothing when there is nothing wrong', () => {
    expect(complaintOf([], ontology())).toBeUndefined();
  });

  it('names the term, the kind and the near miss, in one sentence a model can act on', () => {
    const findings = checkQuery('select ?n where { ?s :singers\\#name ?n }', ontology());
    const sentence = complaintOf(findings, ontology());
    expect(sentence).toContain('`singers#name` is not a predicate in this graph');
    expect(sentence).toContain('it holds `singer#name`');
    expect(sentence).toContain('Write the query again using only the classes and properties named');
  });

  it('caps the terms it names and counts the rest, so a broken answer cannot fill the prompt', () => {
    const findings = checkQuery(
      'select * where { ?a a :c1 . ?b a :c2 . ?c a :c3 . ?d a :c4 . }',
      ontology(),
    );
    const sentence = complaintOf(findings, ontology()) as string;
    expect(sentence).toContain('(and 1 more)');
  });

  it('withholds the sentence when the ontology has lines it could not read', () => {
    // A predicate missing from a half-read graph may be the reader's gap. Repairing on that basis
    // would rewrite correct answers and look like a working mechanism while making the arm worse.
    const findings = checkQuery('select ?n where { ?s :singers\\#name ?n }', ontology());
    expect(complaintOf(findings, ontology({ unparsed: 3 }))).toBeUndefined();
  });

  it('never mentions a gold query, because it has never seen one', () => {
    const findings = checkQuery('select ?n where { ?s :singers\\#name ?n }', ontology());
    const sentence = complaintOf(findings, ontology()) as string;
    expect(sentence).not.toContain('select');
    expect(sentence).not.toContain('where');
  });
});

describe('validateAnswers', () => {
  const rows = [
    { db_id: 'concert_singer', predicted_sparql: 'select ?n where { ?s a :singer . ?s :singer\\#name ?n }' },
    { db_id: 'concert_singer', predicted_sparql: 'select ?n where { ?s a :singer . ?s :singer\\#nme ?n }' },
    { db_id: 'concert_singer', predicted_sparql: '' },
    { db_id: 'orchestra', predicted_sparql: 'select ?n where { ?s a :conductor . }' },
  ];

  it('counts the answers that name something absent, by kind, and skips a refusal', () => {
    const reading = validateAnswers(rows, new Map([
      ['concert_singer', ontology()],
      ['orchestra', { classes: [], properties: [], truncated: false, unparsed: 0 }],
    ]));
    // Three of the four rows hold a query: one names `singer#nme`, one is on the empty graph.
    expect(reading.answers).toBe(3);
    expect(reading.flagged).toBe(1);
    expect(reading.predicates).toBe(1);
    expect(reading.classes).toBe(0);
    expect(reading.examples).toEqual(['singer#nme (1)']);
    expect(reading.empty).toEqual(['orchestra']);
  });

  it('counts a class apart from a predicate, because the two are different inventions', () => {
    const reading = validateAnswers(
      [{ db_id: 'concert_singer', predicted_sparql: 'select ?s where { ?s a :singers . }' }],
      new Map([['concert_singer', ontology()]]),
    );
    expect(reading.flagged).toBe(1);
    expect(reading.predicates).toBe(0);
    expect(reading.classes).toBe(1);
    expect(reading.examples).toEqual(['a singers (1)']);
  });

  it('says which graph could not be judged, and why, on a second line', () => {
    const reading = validateAnswers(rows, new Map([
      ['concert_singer', ontology({ unparsed: 2 })],
      ['orchestra', { classes: [], properties: [], truncated: false, unparsed: 0 }],
    ]));
    expect(reading.withheld).toEqual(['concert_singer']);
    const lines = describeValidation(reading);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('1 of 3 answers name a term their graph does not hold');
    expect(lines[1]).toContain('withheld on concert_singer: the ontology is a fragment');
    expect(lines[1]).toContain('orchestra holds no triples');
  });

  it('reports a clean board in one line and no notes', () => {
    const reading = validateAnswers([rows[0]!], new Map([['concert_singer', ontology()]]));
    expect(reading.flagged).toBe(0);
    const lines = describeValidation(reading);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe('validate: 0 of 1 answers name a term their graph does not hold (0 predicates, 0 classes)');
  });

  it('leaves an answer alone when its graph is not in the map at all', () => {
    const reading = validateAnswers([rows[0]!], new Map());
    expect(reading.answers).toBe(1);
    expect(reading.flagged).toBe(0);
  });
});
