/**
 * Pruning, tested on the questions that decide whether it is safe: does it keep what the question
 * names, does it keep everything a question it cannot read deserves, and does it stay out of the
 * schema type where a lexical rule is unsound.
 *
 * The corpus-level invariant — a pruned prompt still names every IRI the human query uses — is a
 * separate file, because it depends on the benchmark fixtures and this one does not.
 */
import { describe, expect, it } from 'vitest';
import type { GraphSchema, OntologySchema } from '@agentix-e/nl2charts-spec';
import { nameParts, pruneSchema, questionTokens } from '../src/graph-prune.js';

const ONTOLOGY: OntologySchema = {
  name: 'films',
  classes: ['http://ex/Film', 'http://ex/Person'],
  predicates: [
    { name: 'http://ex/name', numeric: false },
    { name: 'http://ex/director', numeric: false },
    { name: 'http://ex/releaseYear', numeric: true },
  ],
  entities: [
    { iri: 'http://ex/film_Inception', label: 'Inception' },
    { iri: 'http://ex/film_Parasite', label: 'Parasite' },
    { iri: 'http://ex/person_Nolan', label: 'Christopher Nolan' },
    { iri: 'http://ex/place_Beijing', label: 'Beijing' },
  ],
};

const GRAPH: GraphSchema = {
  name: 'ldbc',
  labels: ['Person', 'City'],
  relationshipTypes: ['personIsLocatedIn'],
  properties: [{ name: 'name', numeric: false, labels: ['Person', 'City'] }],
  relationshipEnds: [{ type: 'personIsLocatedIn', from: 'Person', to: 'City' }],
};

function prunedOntology(question: string): OntologySchema {
  return pruneSchema(ONTOLOGY, question) as OntologySchema;
}

describe('questionTokens and nameParts', () => {
  it('keeps the words that carry vocabulary and drops the grammar', () => {
    // Nothing here is stemmed, so "cities" stays "cities": the schema word generates its own
    // plural forms instead, which is the one direction that cannot make both sides wrong.
    expect([...questionTokens('How many cities are there in the country?')].sort()).toEqual([
      'cities',
      'country',
    ]);
  });

  it('splits a camel-case schema name into the words a person would say', () => {
    expect(nameParts('releaseYear')).toEqual(['release', 'year']);
    expect(nameParts('Christopher Nolan')).toEqual(['christopher', 'nolan']);
  });

  it('leaves a single-word name alone', () => {
    expect(nameParts('Tagclass')).toEqual(['tagclass']);
  });
});

describe('pruneSchema over an ontology', () => {
  it('prunes individuals to the ones the question names', () => {
    const pruned = prunedOntology('How many people acted in Parasite?');
    expect(pruned.entities?.map((entity) => entity.label)).toEqual(['Parasite']);
  });

  it('keeps every predicate, because a question that never says "director" still needs it', () => {
    const pruned = prunedOntology('How many people acted in Parasite?');
    expect(pruned.predicates).toEqual(ONTOLOGY.predicates);
  });

  it('keeps every class, because a class is what a count without a named member needs', () => {
    const pruned = prunedOntology('How many films are there?');
    expect(pruned.classes).toEqual(ONTOLOGY.classes);
  });

  it('keeps the one individual it matched, and nothing beside it', () => {
    const pruned = prunedOntology('What is the population of Beijing?');
    expect(pruned.entities).toEqual([{ iri: 'http://ex/place_Beijing', label: 'Beijing' }]);
  });

  it('reaches an individual through the whole stem of its IRI when no label matches', () => {
    // Two films share the `film_` prefix, so a rule that matched one part of a stem would keep
    // both — and "Inception" is not in this question.
    const pruned = prunedOntology('Who directed film_Parasite?');
    expect(pruned.entities?.map((entity) => entity.label)).toEqual(['Parasite']);
  });

  it('reaches a multi-word label through any one of its words', () => {
    expect(prunedOntology('What did Nolan direct?').entities?.map((entity) => entity.label)).toEqual([
      'Christopher Nolan',
    ]);
  });

  it('tolerates a plural in the question', () => {
    expect(prunedOntology('How many Parasites are there?').entities).toHaveLength(1);
  });

  it('returns the argument itself when it recognizes no individual', () => {
    // A question this module cannot read is not evidence that the vocabulary is irrelevant, and
    // pruning to nothing would be strictly worse than not pruning at all.
    expect(prunedOntology('zzz qqq')).toBe(ONTOLOGY);
  });

  it('returns the argument itself when every individual is named, so nothing was pruned', () => {
    const pruned = prunedOntology('Compare Inception, Parasite, Christopher Nolan and Beijing.');
    expect(pruned).toBe(ONTOLOGY);
  });

  it('is idempotent, so pruning a pruned schema changes nothing', () => {
    const once = prunedOntology('How many people acted in Parasite?');
    expect(pruneSchema(once, 'How many people acted in Parasite?')).toBe(once);
  });

  it('never invents a word: every individual it keeps was in the schema', () => {
    const pruned = prunedOntology('How many people acted in Parasite?');
    for (const entity of pruned.entities ?? []) expect(ONTOLOGY.entities).toContainEqual(entity);
  });

  it('returns an ontology with no individuals unchanged', () => {
    const none: OntologySchema = { ...ONTOLOGY, entities: undefined };
    expect(pruneSchema(none, 'How many films are there?')).toBe(none);
  });
});

describe('pruneSchema refuses the schema type it cannot prune safely', () => {
  it('returns a graph schema unchanged, because a value is not a label', () => {
    // "people who live in Glasgow" needs `City` and contains no word of it: the thing it names is
    // a value, and a graph schema does not carry values. Pruning here would drop the table the
    // answer needs and the arm's score would fall as if the model had got worse.
    const question = 'What are the names of people who live in Glasgow?';
    expect(pruneSchema(GRAPH, question)).toBe(GRAPH);
  });
});
