import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { RelationshipDef, SemanticModel, TableDef } from '../model.js';
import { columnOf, tableOf } from '../model.js';
import type { GraphMapping } from './types.js';

/** Default IRI base used when a graph target is compiled without one. */
export const DEFAULT_IRI_BASE = 'https://nl2charts.dev/graph/';

/**
 * The stable identity of a relationship within a model: the two tables and the two joined
 * column names. `RelationshipDef` has no name field; this tuple is its name.
 */
export function relationshipId(relationship: RelationshipDef): string {
  return `${relationship.from}_${relationship.to}_${relationship.on.from}_${relationship.on.to}`;
}

function normalizeIriBase(iriBase: string): string {
  const trimmed = iriBase.trim();
  if (trimmed === '') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'iriBase must not be empty', undefined, {
      code: 'MISSING_IRI_BASE',
    });
  }
  return trimmed.endsWith('/') || trimmed.endsWith('#') ? trimmed : `${trimmed}/`;
}

function explicitKey(model: SemanticModel, table: TableDef): readonly string[] | undefined {
  if (table.key === undefined) return undefined;
  if (table.key.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `table "${table.name}" declares an empty key`, undefined, {
      code: 'MISSING_GRAPH_KEY',
      table: table.name,
      reason: 'empty',
    });
  }
  for (const column of table.key) columnOf(model, table.name, column);
  return [...table.key];
}

/**
 * Key derived from relationships when the table declares none: the referenced-side columns of
 * every many-to-one (or one-to-one) relationship pointing at the table, or the source columns
 * of a one-to-one relationship leaving it. Two different candidate keys are an ambiguity,
 * reported rather than resolved by picking the first.
 */
function derivedKey(model: SemanticModel, table: TableDef): readonly string[] | undefined {
  const candidates: string[][] = [];
  const seen = new Set<string>();
  const offer = (columns: string[]): void => {
    const signature = columns.join(',');
    if (seen.has(signature)) return;
    seen.add(signature);
    candidates.push(columns);
  };
  for (const relationship of model.relationships) {
    if (
      relationship.to === table.name &&
      (relationship.cardinality === 'many_to_one' || relationship.cardinality === 'one_to_one')
    ) {
      offer([relationship.on.to]);
    } else if (relationship.from === table.name && relationship.cardinality === 'one_to_one') {
      offer([relationship.on.from]);
    }
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length > 1) {
    throw toNl2ChartsError(
      'NL2C_E_INVALID_INPUT',
      `table "${table.name}" has more than one candidate relationship key`,
      undefined,
      { code: 'MISSING_GRAPH_KEY', table: table.name, reason: 'ambiguous', candidates: candidates.map((key) => key.join(',')) },
    );
  }
  return candidates[0] as string[];
}

/**
 * Edge types for every relationship. The default is `FROM_TO` in upper case; when two
 * relationships share a table pair the label gains the source column so the pair stays
 * distinguishable, and a label that still collides is refused.
 */
function edgeTypes(model: SemanticModel): Record<string, string> {
  const counts = new Map<string, number>();
  for (const relationship of model.relationships) {
    const pair = `${relationship.from}__${relationship.to}`;
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  const labels: Record<string, string> = {};
  const used = new Set<string>();
  for (const relationship of model.relationships) {
    const pair = `${relationship.from}__${relationship.to}`;
    // Every relationship was counted in the first pass, so the lookup is always present.
    const collides = (counts.get(pair) as number) > 1;
    const label = collides
      ? `${relationship.from}_${relationship.to}_${relationship.on.from}`.toUpperCase()
      : `${relationship.from}_${relationship.to}`.toUpperCase();
    if (used.has(label)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `two relationships share the edge type "${label}"`, undefined, {
        code: 'DUPLICATE_RELATIONSHIP',
        relationship: relationshipId(relationship),
        edgeType: label,
      });
    }
    used.add(label);
    labels[relationshipId(relationship)] = label;
  }
  return labels;
}

export interface DeriveGraphMappingOptions {
  readonly iriBase: string;
  readonly classOf?: Readonly<Record<string, string>>;
  readonly propertyOf?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly relationshipOf?: Readonly<Record<string, string>>;
  readonly relationshipIriOf?: Readonly<Record<string, string>>;
}

/**
 * Derive the graph naming map from a semantic model. Every table and readable column gets a
 * name; keys come from `TableDef.key` or from relationships; overrides are validated against
 * the model so a typo is an error and not a silently ignored mapping.
 */
export function deriveGraphMapping(model: SemanticModel, options: DeriveGraphMappingOptions): GraphMapping {
  const iriBase = normalizeIriBase(options.iriBase);
  const keys: Record<string, readonly string[]> = {};
  const classOf: Record<string, string> = {};
  const propertyOf: Record<string, Record<string, string>> = {};
  for (const table of model.tables) {
    const key = explicitKey(model, table) ?? derivedKey(model, table);
    if (key !== undefined) keys[table.name] = key;
    classOf[table.name] = table.name;
    const properties: Record<string, string> = {};
    for (const column of table.columns) {
      if (column.masked !== true) properties[column.name] = column.name;
    }
    propertyOf[table.name] = properties;
  }
  for (const [tableName, className] of Object.entries(options.classOf ?? {})) {
    tableOf(model, tableName);
    classOf[tableName] = className;
  }
  for (const [tableName, columns] of Object.entries(options.propertyOf ?? {})) {
    tableOf(model, tableName);
    const properties = propertyOf[tableName] as Record<string, string>;
    for (const [column, name] of Object.entries(columns)) {
      columnOf(model, tableName, column);
      properties[column] = name;
    }
  }
  const relationshipOf = edgeTypes(model);
  const relationshipIriOf: Record<string, string> = {};
  for (const relationship of model.relationships) {
    const id = relationshipId(relationship);
    relationshipIriOf[id] = `${iriBase}rel/${id}`;
  }
  for (const [id, value] of Object.entries(options.relationshipOf ?? {})) {
    if (!(id in relationshipOf)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `relationshipOf names unknown relationship "${id}"`, undefined, {
        code: 'UNKNOWN_RELATIONSHIP',
        relationship: id,
      });
    }
    relationshipOf[id] = value;
  }
  for (const [id, value] of Object.entries(options.relationshipIriOf ?? {})) {
    if (!(id in relationshipIriOf)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `relationshipIriOf names unknown relationship "${id}"`, undefined, {
        code: 'UNKNOWN_RELATIONSHIP',
        relationship: id,
      });
    }
    relationshipIriOf[id] = value;
  }
  return { iriBase, keys, classOf, propertyOf, relationshipOf, relationshipIriOf };
}
