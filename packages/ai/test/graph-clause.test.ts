import { describe, expect, it } from 'vitest';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { clauseVocabularyOf } from '../src/graph-clause.js';
import { createGraphLlmGenerator } from '../src/graph-llm.js';
import { createReplayProvider } from '../src/replay.js';

/**
 * The shipped product runs the clause normaliser as deterministic post-processing over the reply.
 *
 * Round 390 replayed the pipeline twice over the frozen CypherBench reading (44 won, 5 lost, net +39,
 * exact McNemar p = 7.60e-9, identical both times). These cases pin the two things the product needs
 * from that result: the vocabulary is derived from the schema the caller owns, and the switch is the
 * only thing that turns the pass on — off by default, so every arm that did not measure it keeps the
 * statement its reading described.
 */
const SCHEMA: GraphSchema = {
  name: 'nba',
  labels: ['Player', 'Team'],
  relationshipTypes: ['playsFor'],
  properties: [
    { name: 'name', numeric: false },
    { name: 'owners', numeric: false, labels: ['Team'], list: 'string' },
    { name: 'date_of_birth', numeric: false, labels: ['Player'], date: true },
  ],
  relationshipEnds: [{ type: 'playsFor', from: 'Player', to: 'Team' }],
};

describe('clauseVocabularyOf — the schema facts the rewrites read', () => {
  it('takes the list columns, the date columns and the relationship ends from the schema', () => {
    const vocabulary = clauseVocabularyOf(SCHEMA);
    expect([...vocabulary.listProps]).toEqual(['owners']);
    expect([...vocabulary.dateProps]).toEqual(['date_of_birth']);
    expect(vocabulary.relationEnds.get('playsFor')).toEqual({ from: 'Player', to: 'Team' });
  });

  it('leaves a hand-written schema with no facts silent', () => {
    const vocabulary = clauseVocabularyOf({
      name: 'flat',
      labels: ['Person'],
      relationshipTypes: ['knows'],
      properties: [{ name: 'name', numeric: false }],
    });
    expect(vocabulary.listProps.size).toBe(0);
    expect(vocabulary.dateProps.size).toBe(0);
    expect(vocabulary.relationEnds.size).toBe(0);
  });
});

describe('createGraphLlmGenerator — the clause normaliser switch', () => {
  const QUESTION = 'Which players do we have?';
  const REPLY = JSON.stringify({ query: 'MATCH (p:Player) RETURN DISTINCT p.name', kind: 'TABLE' });

  it('rewrites the statement when the arm asks, and reports the rules that fired', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'players', response: REPLY }]),
      clauseNormaliser: true,
    });
    const delegated = await generator.plan('cypher', QUESTION, SCHEMA);
    expect(delegated.plan.query).toBe('MATCH (p:Player) WITH DISTINCT p RETURN p.name');
    expect(delegated.normalised).toEqual(['distinct-grain-lift']);
    expect(delegated.rewrites).toEqual(['clause-normaliser']);
  });

  it('leaves the statement alone when the arm does not ask, because that is the reading', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'players', response: REPLY }]),
    });
    const delegated = await generator.plan('cypher', QUESTION, SCHEMA);
    expect(delegated.plan.query).toBe('MATCH (p:Player) RETURN DISTINCT p.name');
    expect(delegated.normalised).toBeUndefined();
    expect(delegated.rewrites).toBeUndefined();
  });

  it('reports nothing when the normaliser fires no rule', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([
        { match: 'players', response: JSON.stringify({ query: 'MATCH (p:Player) RETURN p.name', kind: 'TABLE' }) },
      ]),
      clauseNormaliser: true,
    });
    const delegated = await generator.plan('cypher', QUESTION, SCHEMA);
    expect(delegated.plan.query).toBe('MATCH (p:Player) RETURN p.name');
    expect(delegated.normalised).toBeUndefined();
    expect(delegated.rewrites).toBeUndefined();
  });

  it('does not touch a SPARQL statement, because the rules are Cypher clause shapes', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([
        { match: 'players', response: JSON.stringify({ query: 'SELECT ?x WHERE { ?x <http://ex/name> ?n }', kind: 'TABLE' }) },
      ]),
      clauseNormaliser: true,
    });
    const delegated = await generator.plan('sparql', QUESTION, {
      name: 'geo',
      classes: [],
      predicates: [{ name: 'http://ex/name', numeric: false }],
    });
    expect(delegated.normalised).toBeUndefined();
    expect(delegated.rewrites).toBeUndefined();
  });
});
