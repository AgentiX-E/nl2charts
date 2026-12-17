/**
 * The benchmark-side view of the clause normaliser.
 *
 * The rewrites themselves live in `packages/ai/src/graph-clause.ts`, because the shipped product
 * runs them as deterministic post-processing after a model writes a statement. This module keeps
 * the benchmark's names — including `graphSchemaOfVocabulary`, which turns the ceiling's
 * vocabulary into the schema the arrow repair reads — so `eval/graph/clause-replay.ts` and the
 * rewrite tests price exactly the code the product ships.
 */
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import type { SchemaVocabulary } from './clause-ceiling.js';

export {
  applyClauseRewrites,
  extractDateYear,
  flipSchemaArrows,
  guardOptionalMatch,
  liftDistinctGrain,
  rewriteListComparisons,
  rewriteTopKCompare,
  unwindListProjection,
} from '../../packages/ai/src/graph-clause.js';
export type { ClauseRewrite, ClauseVocabulary } from '../../packages/ai/src/graph-clause.js';

/** The schema as the arrow repair wants it, built from the same vocabulary the ceiling priced. */
export function graphSchemaOfVocabulary(vocabulary: SchemaVocabulary): GraphSchema {
  return {
    name: 'clause-normaliser',
    labels: [...new Set([...vocabulary.relationEnds.values()].flatMap((end) => [end.from, end.to]))],
    relationshipTypes: [...vocabulary.relationEnds.keys()],
    properties: [...vocabulary.listProps].map((name) => ({ name, numeric: false, list: 'string' })),
    relationshipEnds: [...vocabulary.relationEnds.entries()].map(([type, end]) => ({
      type,
      from: end.from,
      to: end.to,
    })),
  } as GraphSchema;
}
