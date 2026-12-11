/**
 * The corpus and the archive do not always name the same predicate, and that is measurable
 * without an engine: the query says `:airlines\#ref-uid`, the graph says `flights\#join-airline`
 * and holds no `ref-uid` at all. A pattern over a predicate that does not exist cannot match, so
 * the question is unanswerable before a model is called — and a blank answer is what an execution
 * comparison calls equal to another blank answer.
 *
 * These tests pin the spelling rules on both sides. Both are literal text, and the interesting
 * cases are the ones a regex written from the shape of the data would get wrong: the escaped `#`,
 * a table name with underscores, a property with a hyphen.
 */
import { describe, expect, it } from 'vitest';
import {
  absentPredicates,
  ConformanceTally,
  predicatesHeld,
  predicatesUsed,
} from '../eval/text2sparql/conformance.js';

describe('predicatesUsed', () => {
  it('reads the escaped local name the corpus writes', () => {
    expect([...predicatesUsed('select ?n where { ?t :country\\#name ?n }')]).toEqual(['country#name']);
  });

  it('reads a table with underscores and a property with a hyphen', () => {
    const query = 'select ?s where { ?s :student_transcripts_tracking\\#ref-degree_program_id ?d }';
    expect([...predicatesUsed(query)]).toEqual(['student_transcripts_tracking#ref-degree_program_id']);
  });

  it('does not read a variable as a predicate, because a variable starts with ?', () => {
    expect([...predicatesUsed('select ?t1_name where { ?t1 :singer\\#name ?t1_name }')]).toEqual(['singer#name']);
  });

  it('reads nothing from a query with no escaped name, which is a different spelling', () => {
    expect([...predicatesUsed('select ?s where { ?s a :singer }')]).toEqual([]);
  });
});

describe('predicatesHeld', () => {
  it('reads the full IRI the materialiser writes', () => {
    const graph = '<http://x> <http://valuenet/ontop/country#name> "A" .';
    expect([...predicatesHeld(graph)]).toEqual(['country#name']);
  });

  it('ignores the rdf:type IRI, which is not a property of the ontology', () => {
    const graph = '<http://x> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://valuenet/ontop/country> .';
    expect([...predicatesHeld(graph)]).toEqual([]);
  });
});

describe('absentPredicates', () => {
  it('names what the graph does not hold, sorted so a log line does not move between runs', () => {
    const held = predicatesHeld('<http://x> <http://valuenet/ontop/airlines#uid> "1" .');
    const query = 'select ?a where { ?x :airlines\\#ref-uid ?a . ?x :airlines\\#country ?c }';
    expect(absentPredicates(query, held)).toEqual(['airlines#country', 'airlines#ref-uid']);
  });

  it('says nothing when every predicate the query names is in the graph', () => {
    const held = predicatesHeld('<http://x> <http://valuenet/ontop/singer#name> "Alice" .');
    expect(absentPredicates('select ?n where { ?s :singer\\#name ?n }', held)).toEqual([]);
  });
});

describe('ConformanceTally', () => {
  it('counts a pair once however many predicates are missing, and ranks the examples', () => {
    const tally = new ConformanceTally();
    tally.add(['airlines#ref-uid', 'airlines#country'], true);
    tally.add(['airlines#ref-uid'], false);
    tally.add([], true);
    expect(tally.reading()).toEqual({
      pairsUsingAbsent: 2,
      blankGoldsUsingAbsent: 1,
      examples: ['airlines#ref-uid (2)', 'airlines#country (1)'],
      unjudged: 0,
    });
  });

  it('breaks a tie by name, so two runs print the same five examples', () => {
    const tally = new ConformanceTally();
    tally.add(['b#two'], false);
    tally.add(['a#one'], false);
    expect(tally.reading().examples).toEqual(['a#one (1)', 'b#two (1)']);
  });

  it('keeps five examples and says nothing about the rest', () => {
    const tally = new ConformanceTally();
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) tally.add([`t#${name}`], false);
    expect(tally.reading().examples).toHaveLength(5);
    expect(tally.reading().pairsUsingAbsent).toBe(6);
  });

  it('reads an untouched tally as a board whose vocabulary matches', () => {
    expect(new ConformanceTally().reading()).toEqual({
      pairsUsingAbsent: 0,
      blankGoldsUsingAbsent: 0,
      examples: [],
      unjudged: 0,
    });
  });

  it('keeps the pairs it could not judge out of both columns, and reports how many there were', () => {
    const tally = new ConformanceTally();
    tally.add(['singer#age'], true);
    tally.skip(3);
    const reading = tally.reading();
    expect(reading.pairsUsingAbsent).toBe(1);
    expect(reading.blankGoldsUsingAbsent).toBe(1);
    expect(reading.unjudged).toBe(3);
    // A skipped pair must not become an example of anything: there was no text to read.
    expect(reading.examples).toEqual(['singer#age (1)']);
  });
});
