/**
 * Test-only materialisers from relational rows to the graph shapes the target contract defines.
 *
 * The SPARQL and Cypher renderers read a deterministic `GraphMapping`; a test that wants to
 * execute their output needs the same rows in a graph store, built from the same mapping. These
 * functions live in `devkit` because nothing in the product should create fixture graphs: the
 * product compiles a statement, the caller owns the store.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { RDF_TYPE_IRI, relationshipId, sparqlLiteral } from '@agentix-e/nl2charts-core/semantic';
import type { GraphMapping, SemanticModel } from '@agentix-e/nl2charts-core/semantic';

export type RowTable = Readonly<Record<string, unknown>>;

/** Rows per table, keyed by the model's table name. */
export type MaterializedRows = Readonly<Record<string, readonly RowTable[]>>;

function encodePart(value: string): string {
  return encodeURIComponent(value);
}

/**
 * The IRI of one row under a mapping. The key columns are percent-encoded pairs joined by `&`
 * after the class name, so a numeric and a string key produce the same IRI a store would.
 */
export function rowIriOf(mapping: GraphMapping, table: string, row: RowTable): string {
  const key = mapping.keys[table];
  if (key === undefined || key.length === 0) {
    throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `graph mapping has no key for table "${table}"`, undefined, {
      code: 'MISSING_GRAPH_KEY',
      target: 'sparql',
      table,
    });
  }
  const className = mapping.classOf[table] as string;
  const pairs = key.map((column) => `${encodePart(column)}=${encodePart(String(row[column]))}`);
  return `${mapping.iriBase}${className}/${pairs.join('&')}`;
}

function literalValue(value: unknown): string | number | boolean | Date {
  if (typeof value === 'bigint') return Number(value);
  return value as string | number | boolean | Date;
}

/**
 * Materialise rows as N-Triples lines under a mapping: one `rdf:type` triple and one triple per
 * readable non-null column for every row, then one triple per relationship match. The output is
 * deterministic for the same input order, and a table with rows but no key is refused rather
 * than given an invented IRI.
 */
export function rowsToTriples(model: SemanticModel, rows: MaterializedRows, mapping: GraphMapping): string[] {
  const lines: string[] = [];
  const byTable = new Map<string, { readonly rows: readonly RowTable[]; readonly iri: (row: RowTable) => string }>();
  for (const table of model.tables) {
    const tableRows = rows[table.name] ?? [];
    if (tableRows.length > 0 && (mapping.keys[table.name] === undefined || mapping.keys[table.name]?.length === 0)) {
      throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `graph mapping has no key for table "${table.name}"`, undefined, {
        code: 'MISSING_GRAPH_KEY',
        target: 'sparql',
        table: table.name,
      });
    }
    const iri = (row: RowTable): string => rowIriOf(mapping, table.name, row);
    const classIri = `<${mapping.iriBase}${mapping.classOf[table.name] as string}>`;
    for (const row of tableRows) {
      const subject = iri(row);
      lines.push(`<${subject}> <${RDF_TYPE_IRI}> ${classIri} .`);
      for (const column of table.columns) {
        if (column.masked === true) continue;
        const value = row[column.name];
        if (value === null || value === undefined) continue;
        const property = mapping.propertyOf[table.name]?.[column.name];
        if (property === undefined) {
          throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `column ${table.name}.${column.name} has no property mapping`, undefined, {
            code: 'TARGET_UNSUPPORTED_FEATURE',
            target: 'sparql',
            feature: 'maskedColumn',
            column: `${table.name}.${column.name}`,
          });
        }
        lines.push(`<${subject}> <${mapping.iriBase}${table.name}#${property}> ${sparqlLiteral(literalValue(value), column.type)} .`);
      }
    }
    byTable.set(table.name, { rows: tableRows, iri });
  }
  for (const relationship of model.relationships) {
    const relIri = mapping.relationshipIriOf[relationshipId(relationship)];
    const from = byTable.get(relationship.from);
    const to = byTable.get(relationship.to);
    if (from === undefined || to === undefined || relIri === undefined) continue;
    for (const fromRow of from.rows) {
      const key = String(fromRow[relationship.on.from]);
      for (const toRow of to.rows) {
        if (String(toRow[relationship.on.to]) !== key) continue;
        lines.push(`<${from.iri(fromRow)}> <${relIri}> <${to.iri(toRow)}> .`);
      }
    }
  }
  return lines;
}
