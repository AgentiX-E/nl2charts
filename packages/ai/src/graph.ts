/**
 * The graph-query subpath of `ai`: generation and end-to-end answering, together.
 *
 * A subpath rather than part of the main entry because a deployment that only turns
 * questions into SQL should not carry a graph pipeline's contract in its bundle, and a
 * deployment that only speaks SPARQL should not import a column linker. Both modules are
 * pure: no driver, no transport, no model SDK.
 */
export { generateCypherPlan, generateSparqlPlan, graphGeneratorRules } from './graph-generate.js';
export type { GraphGenerationDialect } from './graph-generate.js';
export { createGraphLlmGenerator, failedTurnMessages, isReadOnlyCypher, isReadOnlySparql, planFromReply, schemaDdl } from './graph-llm.js';
export { PATH_BLOCK_HEADING, PATH_CAP, pathText, renderPathBlock, twoHopPaths } from './graph-paths.js';
export type { TwoHopPath } from './graph-paths.js';
export { nameParts, pruneSchema, questionTokens } from './graph-prune.js';
export { repairCypherArrows } from './graph-repair.js';
export { regroupByAggregate } from './sparql-group.js';
export type { RegroupedAggregate } from './sparql-group.js';
export { repairVocabulary, vocabularyOfSchema } from './sparql-vocabulary.js';
export type { VocabularyRenaming, VocabularyRepair } from './sparql-vocabulary.js';
// The term scanner is part of the surface rather than an implementation detail: a reader that needs
// to know which names a statement writes (a census, a linter, a rewrite) must use the same scan the
// repair uses, or it will disagree with it about what a name is.
export { masked, prefixesOf, prologueEnd, termsOf } from './sparql-terms.js';
export type { SparqlTerm, SparqlTermKind } from './sparql-terms.js';
export { trimUnaskedColumns } from './graph-columns.js';
export type {
  DelegatedDialect,
  GraphExample,
  DelegatedFollowUp,
  DelegatedPlan,
  GraphLlmGenerator,
  GraphLlmOptions,
  Projection,
  RelationshipDirection,
  RelationshipForm,
} from './graph-llm.js';
export { classifyEnvelope, createGraphAsk, renderText } from './graph-ask.js';
export type { GraphAsk, GraphAskOptions, GraphAskRequest, GraphRenderer } from './graph-ask.js';
