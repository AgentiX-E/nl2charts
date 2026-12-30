export { assertTargetSupports } from './assert.js';
export type { TargetSupportOptions } from './assert.js';
export { targetCapabilities } from './capabilities.js';
export { DEFAULT_IRI_BASE, deriveGraphMapping, relationshipId } from './mapping.js';
export type { DeriveGraphMappingOptions } from './mapping.js';
export type { GraphMapping, MetricKind, QueryTarget, TargetCapabilities } from './types.js';
export { RDF_TYPE_IRI, XSD_NAMESPACE, escapeLiteral, renderSparqlPlan, sparqlLiteral } from './sparql.js';
export { cypherLiteral, escapeCypherString, renderCypherPlan } from './cypher.js';
