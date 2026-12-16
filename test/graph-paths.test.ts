/**
 * The two-hop relationship path block: schema derivation, the cap, and its prompt wiring.
 *
 * The block is derived from `relationshipEnds` only, so the fixture is a three-label chain
 * (Actor -> Movie -> Studio) with a second first hop (Actor -> Movie via DIRECTED). The generator
 * cases pin that the block is appended only when asked for, that a schema with no chain adds no
 * bytes, and that SPARQL refuses the option instead of printing a block about relationships.
 */
import { describe, expect, it } from 'vitest';
import {
  PATH_BLOCK_HEADING,
  PATH_CAP,
  pathText,
  renderPathBlock,
  twoHopPaths,
} from '../packages/ai/src/graph-paths.js';
import { createGraphLlmGenerator } from '../packages/ai/src/graph-llm.js';
import type { LlmProvider } from '../packages/ai/src/provider.js';
import type { GraphSchema, OntologySchema } from '../packages/spec/src/graph.js';

const SCHEMA: GraphSchema = {
  name: 'nba',
  labels: ['Actor', 'Movie', 'Studio'],
  relationshipTypes: ['ACTED_IN', 'PRODUCED_BY', 'DIRECTED'],
  properties: [],
  relationshipEnds: [
    { type: 'ACTED_IN', from: 'Actor', to: 'Movie' },
    { type: 'PRODUCED_BY', from: 'Movie', to: 'Studio' },
    { type: 'DIRECTED', from: 'Actor', to: 'Movie' },
  ],
};

const FLAT: GraphSchema = {
  name: 'movie',
  labels: ['Movie', 'Studio'],
  relationshipTypes: ['PRODUCED_BY'],
  properties: [],
  relationshipEnds: [{ type: 'PRODUCED_BY', from: 'Movie', to: 'Studio' }],
};

const ONTOLOGY: OntologySchema = { name: 'ont', classes: [], predicates: [] };

function recordingProvider(prompts: string[]): LlmProvider {
  return {
    id: 'recording',
    model: 'recording',
    async complete(request) {
      prompts.push(request.messages[0]?.content ?? '');
      return {
        model: 'recording',
        text: '{"query":"MATCH (m:Movie) RETURN m.title","kind":"TABLE"}',
      };
    },
  };
}

describe('two-hop paths', () => {
  it('derives directed chains in relationshipEnds order and prints them', () => {
    const paths = twoHopPaths(SCHEMA);
    expect(paths.map((path) => path.key)).toEqual([
      'Actor|ACTED_IN|Movie|PRODUCED_BY|Studio',
      'Actor|DIRECTED|Movie|PRODUCED_BY|Studio',
    ]);
    expect(pathText(paths[0]!)).toBe('(:Actor)-[:ACTED_IN]->(:Movie)-[:PRODUCED_BY]->(:Studio)');
    expect(renderPathBlock(SCHEMA)).toBe(
      `${PATH_BLOCK_HEADING}\n`
        + '  (:Actor)-[:ACTED_IN]->(:Movie)-[:PRODUCED_BY]->(:Studio)\n'
        + '  (:Actor)-[:DIRECTED]->(:Movie)-[:PRODUCED_BY]->(:Studio)',
    );
  });

  it('deduplicates repeated endpoint declarations', () => {
    const repeated: GraphSchema = {
      ...SCHEMA,
      relationshipEnds: [
        { type: 'ACTED_IN', from: 'Actor', to: 'Movie' },
        { type: 'ACTED_IN', from: 'Actor', to: 'Movie' },
        { type: 'PRODUCED_BY', from: 'Movie', to: 'Studio' },
      ],
    };
    expect(twoHopPaths(repeated)).toHaveLength(1);
  });

  it('caps the listed paths at maxPaths and defaults the block to six', () => {
    expect(twoHopPaths(SCHEMA, 1)).toHaveLength(1);
    expect(PATH_CAP).toBe(6);
    const wide: GraphSchema = {
      name: 'wide',
      labels: ['A', 'B'],
      relationshipTypes: ['P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W'],
      properties: [],
      relationshipEnds: [
        { type: 'P', from: 'A', to: 'B' },
        { type: 'Q', from: 'A', to: 'B' },
        { type: 'R', from: 'B', to: 'A' },
        { type: 'S', from: 'B', to: 'A' },
        { type: 'T', from: 'A', to: 'B' },
        { type: 'U', from: 'B', to: 'A' },
        { type: 'V', from: 'A', to: 'B' },
        { type: 'W', from: 'B', to: 'A' },
      ],
    };
    expect(twoHopPaths(wide)).toHaveLength(32);
    expect(renderPathBlock(wide).split('\n')).toHaveLength(PATH_CAP + 1);
  });

  it('returns no block for a schema whose endpoints cannot compose a two-hop chain', () => {
    expect(twoHopPaths(FLAT)).toEqual([]);
    expect(renderPathBlock(FLAT)).toBe('');
    expect(renderPathBlock({ ...FLAT, relationshipEnds: undefined })).toBe('');
  });
});

describe('the generator path block', () => {
  it('appends the block after the DDL only when the option is on', async () => {
    const plain: string[] = [];
    const withPaths: string[] = [];
    await createGraphLlmGenerator({ provider: recordingProvider(plain), prune: false })
      .plan('cypher', 'who acted in a movie?', SCHEMA);
    await createGraphLlmGenerator({ provider: recordingProvider(withPaths), prune: false, pathBlock: true })
      .plan('cypher', 'who acted in a movie?', SCHEMA);
    expect(plain[0]).not.toContain(PATH_BLOCK_HEADING);
    expect(withPaths[0]).toContain(`\n${renderPathBlock(SCHEMA)}\n`);
    const ddlAt = withPaths[0]!.indexOf('CREATE REL TABLE');
    const blockAt = withPaths[0]!.indexOf(PATH_BLOCK_HEADING);
    expect(blockAt).toBeGreaterThan(ddlAt);
    expect(withPaths[0]!.length).toBeGreaterThan(plain[0]!.length);
  });

  it('adds no bytes for a schema with no two-hop path', async () => {
    const plain: string[] = [];
    const withPaths: string[] = [];
    await createGraphLlmGenerator({ provider: recordingProvider(plain), prune: false })
      .plan('cypher', 'which studio produced a movie?', FLAT);
    await createGraphLlmGenerator({ provider: recordingProvider(withPaths), prune: false, pathBlock: true })
      .plan('cypher', 'which studio produced a movie?', FLAT);
    expect(withPaths[0]).toBe(plain[0]);
  });

  it('refuses the path block on an ontology, which has no relationship endpoints', async () => {
    await expect(
      createGraphLlmGenerator({ provider: recordingProvider([]), pathBlock: true })
        .plan('sparql', 'who?', ONTOLOGY),
    ).rejects.toThrow(/two-hop path block/);
  });
});
