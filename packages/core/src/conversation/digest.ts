import type { SemanticModel } from '../semantic/model.js';
import { sha256Hex } from './sha256.js';

/** Structural schema shape a digests binds to; `SchemaTable` in `ai` is assignable to it. */
export interface SchemaShape {
  readonly table: string;
  readonly columns: readonly { readonly name: string; readonly type: string }[];
}

/**
 * Canonical JSON: object keys sorted, `undefined` properties omitted, arrays kept in order.
 * Two values that differ only in key order produce the same text, so a digest does not depend
 * on how a model object happened to be written.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const DIGEST_PREFIX = 'sha256-';

/**
 * Content address of a schema: table names with their column names and types, in the order
 * given. Comments, samples and aliases are prompt decoration and do not change the scope.
 */
export function schemaDigest(schema: readonly SchemaShape[]): string {
  const canonical = schema.map((table) => ({
    table: table.table,
    columns: table.columns.map((column) => ({ name: column.name, type: column.type })),
  }));
  return `${DIGEST_PREFIX}${sha256Hex(canonicalJson(canonical))}`;
}

/**
 * Content address of a semantic model: the canonical JSON of the whole model, SHA-256. The
 * same model gives the same digest regardless of key order; any change to a metric definition,
 * dimension, relationship or table changes it.
 */
export function semanticModelDigest(model: SemanticModel): string {
  return `${DIGEST_PREFIX}${sha256Hex(canonicalJson(model))}`;
}
