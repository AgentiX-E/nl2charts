/**
 * Graph-query engines: SPARQL over Oxigraph and Cypher over Kuzu.
 *
 * Both are first-class `Engine` implementations, so a graph statement is a `run()`
 * argument rather than a protocol change: the rest of the pipeline (guard, row cap,
 * timeout, classification, rendering) does not know which dialect produced a row.
 *
 * Two runtime facts are load-bearing and were found by running the engines, not by
 * reading their types:
 *
 * 1. Oxigraph's WASM store frees with `free()`, not `close()`, and the type definition
 *    omits it — so it is called through a narrow assertion and kept idempotent.
 * 2. Kuzu's `query()` returns a `QueryResult` (or an array of them); a single statement
 *    is read with the async `getAll()`. Reading a result synchronously yields no rows.
 *
 * Both engines refuse after `close()` with `NL2C_E_ENGINE_UNAVAILABLE` rather than
 * reaching into a freed handle, because a caller that double-closes is a real caller.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Engine, EngineResult } from '@agentix-e/nl2charts-core';
import type { GraphSchema, OntologySchema, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { readDriverError } from './engine-error.js';

/** The dialects the guard understands; a statement is inspected against one of them. */
export type GraphDialect = 'sparql' | 'cypher';

/** The named refusals `inspectGraphStatement` returns. */
export interface GraphVerdict {
  readonly ok: boolean;
  readonly reason?: 'empty-statement' | 'multiple-statements' | 'banned-keyword' | 'unclassified-statement';
  readonly detail?: string;
}

const SPARQL_READ_HEADS = new Set(['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE']);
const CYPHER_READ_HEADS = new Set(['MATCH', 'OPTIONAL', 'UNWIND', 'WITH', 'RETURN']);
const SPARQL_WRITE_WORDS = ['INSERT', 'DELETE', 'CLEAR', 'DROP', 'CREATE', 'COPY', 'MOVE', 'ADD', 'LOAD'];
const CYPHER_WRITE_WORDS = ['CREATE', 'MERGE', 'DELETE', 'DETACH', 'SET', 'REMOVE', 'DROP', 'CALL', 'FOREACH', 'LOAD'];

/** An IRI may contain `//` and a write word; it is neither a comment nor a keyword. */
const IRI_RE = /^<[A-Za-z][A-Za-z0-9+.-]*:\/\/[^>\s]*>/;

/**
 * Blank literals, comments and IRIs with spaces, preserving offsets.
 *
 * Keeping length means a keyword outside them keeps its position, and an IRI such as
 * `<http://ex/DELETE>` never reads as the keyword `DELETE`. Escaped quotes do not end a
 * literal; an unterminated literal consumes the rest, which the head check then refuses.
 */
function blankProtected(src: string): string {
  const out: string[] = [];
  const blank = (count: number): void => {
    for (let i = 0; i < count; i += 1) out.push(' ');
  };
  let index = 0;
  while (index < src.length) {
    const char = src.charAt(index);
    if (char === '<') {
      const iri = IRI_RE.exec(src.slice(index));
      const token = iri?.[0];
      if (token !== undefined) {
        blank(token.length);
        index += token.length;
        continue;
      }
    }
    if (char === '/' && src.charAt(index + 1) === '/') {
      while (index < src.length && src.charAt(index) !== '\n') {
        blank(1);
        index += 1;
      }
      continue;
    }
    if (char === '/' && src.charAt(index + 1) === '*') {
      blank(2);
      index += 2;
      while (index < src.length && !(src.charAt(index) === '*' && src.charAt(index + 1) === '/')) {
        blank(1);
        index += 1;
      }
      if (index < src.length) {
        blank(2);
        index += 2;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      blank(1);
      index += 1;
      while (index < src.length) {
        if (src.charAt(index) === '\\' && index + 1 < src.length) {
          blank(2);
          index += 2;
          continue;
        }
        if (src.charAt(index) === quote) {
          blank(1);
          index += 1;
          break;
        }
        blank(1);
        index += 1;
      }
      continue;
    }
    out.push(char);
    index += 1;
  }
  return out.join('');
}

/**
 * The read-only lexical gate for a graph statement.
 *
 * It never rewrites: anything it cannot classify as a single read statement is refused
 * with a named reason. It is a gate, not a sandbox — an over-privileged but read-only
 * statement is stopped by the row cap, the read-only account and the timeout, not by
 * trusting this function alone.
 */
export function inspectGraphStatement(query: string, dialect: GraphDialect): GraphVerdict {
  const clean = blankProtected(query);
  const words = clean.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  if (words.length === 0) return { ok: false, reason: 'empty-statement' };

  let separator = clean.indexOf(';');
  while (separator >= 0) {
    if (/[A-Za-z_][A-Za-z0-9_]*/.test(clean.slice(separator + 1))) {
      return { ok: false, reason: 'multiple-statements' };
    }
    separator = clean.indexOf(';', separator + 1);
  }

  const writeWords = dialect === 'sparql' ? SPARQL_WRITE_WORDS : CYPHER_WRITE_WORDS;
  const writeSet = new Set(writeWords);
  for (const word of words) {
    const upper = word.toUpperCase();
    if (writeSet.has(upper)) return { ok: false, reason: 'banned-keyword', detail: `banned word: ${upper.toLowerCase()}` };
  }

  const head = String(words[0]).toUpperCase();
  const readHeads = dialect === 'sparql' ? SPARQL_READ_HEADS : CYPHER_READ_HEADS;
  if (!readHeads.has(head)) return { ok: false, reason: 'unclassified-statement' };
  return { ok: true };
}

/** A JSON value: what a decoded row cell or a normalized value may be. */
export type GraphValue = string | number | boolean | null | undefined | readonly GraphValue[] | { readonly [key: string]: GraphValue };

/**
 * Normalize a value the engine returned: BigInt in the safe range becomes a number,
 * an unsafe one becomes a decimal string (JSON has no BigInt), and arrays and objects
 * are normalized recursively. Primitives pass through unchanged.
 */
export function normalizeValue(value: unknown): GraphValue {
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, GraphValue> = {};
    for (const [key, child] of Object.entries(value)) out[key] = normalizeValue(child);
    return out;
  }
  return value as GraphValue;
}

/**
 * Project an engine result onto the port's `ResultEnvelope`.
 *
 * The engine speaks records — a row is an object keyed by variable — while the port contract
 * speaks tuples, a row aligned with `columns`. The translation lives in the adapter package and
 * not in `spec` so the contract keeps one shape: a graph result whose columns are unnamed (a
 * CONSTRUCT, a path) still has somewhere to put its values. Column order is the engine's, so a
 * projection cannot silently reorder a series into a table.
 */
export function envelopeOf(result: {
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}): ResultEnvelope {
  return {
    form: 'rows',
    columns: result.columns,
    rows: result.rows.map((row) => result.columns.map((column) => row[column])),
  };
}

const CLOSED_CODE = 'NL2C_E_ENGINE_UNAVAILABLE';

function refuse(message: string, cause?: unknown): never {
  throw toNl2ChartsError(CLOSED_CODE, message, cause, { engine: 'graph' });
}

/** The minimal shape of an Oxigraph store this adapter uses. */
interface OxigraphStore {
  load: (data: string, options: { format: string; base_iri?: string }) => void;
  query: (query: string) => Iterable<Map<string, { value: string }>> | boolean;
  free?: () => void;
}

export interface SparqlEngineOptions {
  /** N-Triples / N-Quads text, one triple or quad per line. */
  readonly data: readonly string[];
  readonly format?: 'nt' | 'nq';
}

/**
 * A SPARQL engine over an in-memory Oxigraph store.
 *
 * The store is loaded once at construction; each `run` executes a read-only statement
 * the caller has already gated. SELECT/CONSTRUCT/DESCRIBE return a binding table keyed
 * by variable; ASK returns a single `ask` boolean row. A parse error is a typed
 * `NL2C_E_ENGINE_FAILED`, never a raw WASM exception.
 */
export async function createSparqlEngine(options: SparqlEngineOptions): Promise<Engine> {
  const oxigraph = (await import('oxigraph')) as unknown as { Store: new () => OxigraphStore };
  const store = new oxigraph.Store();
  const format = 'application/n-quads';
  try {
    store.load(options.data.join('\n'), { format, base_iri: 'http://ex/' });
  } catch (error) {
    store.free?.();
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'the SPARQL fixture is not valid N-Triples/N-Quads', error, {
      engine: 'sparql',
    });
  }

  let closed = false;
  return {
    id: 'sparql-oxigraph',
    dialect: 'sparql',
    streaming: false,
    async run(query: string): Promise<EngineResult> {
      if (closed) refuse('the SPARQL engine is closed');
      let raw: Iterable<Map<string, { value: string }>> | boolean;
      try {
        raw = store.query(query);
      } catch (error) {
        const fields = readDriverError(error);
        throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `SPARQL execution failed: ${fields.message}`, error, {
          engine: 'sparql',
        });
      }
      if (typeof raw === 'boolean') {
        return { columns: ['ask'], rows: [{ ask: raw }] };
      }
      const rows: Record<string, GraphValue>[] = [];
      let columns: string[] = [];
      for (const binding of raw) {
        if (columns.length === 0) columns = [...binding.keys()];
        const row: Record<string, GraphValue> = {};
        for (const [variable, term] of binding) row[variable] = term.value;
        rows.push(row);
      }
      return { columns, rows };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      store.free?.();
    },
  };
}

/** The minimal shape of a Kuzu connection this adapter uses. */
/**
 * The slice of a Kuzu result set this module uses.
 *
 * `close` is in the shape because the binding's own `.d.ts` declares it and because leaving a
 * result set unreleased is not a leak of bytes: the native destructor runs twice at process exit
 * and the process dies with SIGSEGV. A fixture that only reads never showed it, which is why the
 * type was silently wrong until a write was measured.
 */
interface KuzuQueryResult {
  getAll: () => Promise<Record<string, unknown>[]>;
  close: () => void;
}
interface KuzuConnection {
  query: (query: string) => Promise<KuzuQueryResult | KuzuQueryResult[]>;
  close: () => Promise<void>;
}
interface KuzuDatabase {
  close: () => Promise<void>;
}

export interface CypherEngineOptions {
  readonly nodes: readonly {
    readonly id: string;
    readonly labels: readonly string[];
    readonly props: Readonly<Record<string, unknown>>;
  }[];
  readonly edges: readonly {
    readonly from: string;
    readonly to: string;
    readonly type: string;
    readonly props?: Readonly<Record<string, unknown>>;
  }[];
}

/** Infer a Kuzu column type from the first defined value across the fixture. */
function columnType(values: readonly unknown[]): string {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'number') return Number.isInteger(value) ? 'INT64' : 'DOUBLE';
    if (typeof value === 'boolean') return 'BOOL';
    return 'STRING';
  }
  return 'STRING';
}

function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * A Cypher engine over an in-memory Kuzu database.
 *
 * The fixture is materialized into node and relationship tables once, then `run`
 * executes a read-only statement the caller has already gated. A query returns one
 * `QueryResult`; reading it with the async `getAll()` is what yields rows. Values are
 * normalized so a BigInt id becomes a JSON-safe number or string.
 */
export async function createCypherEngine(options: CypherEngineOptions): Promise<Engine> {
  const kuzu = (await import('kuzu')) as unknown as {
    Database: new (path: string) => KuzuDatabase;
    Connection: new (database: KuzuDatabase) => KuzuConnection;
  };
  const database = new kuzu.Database(':memory:');
  const connection = new kuzu.Connection(database);

  cypherSchema(options);
  try {
    await materialize(connection, options);
  } catch (error) {
    await connection.close();
    await database.close();
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'the Cypher fixture could not be loaded', error, {
      engine: 'cypher',
    });
  }

  let closed = false;
  return {
    id: 'cypher-kuzu',
    dialect: 'cypher',
    streaming: false,
    async run(query: string): Promise<EngineResult> {
      if (closed) refuse('the Cypher engine is closed');
      let result: KuzuQueryResult | KuzuQueryResult[];
      try {
        result = await connection.query(query);
      } catch (error) {
        const fields = readDriverError(error);
        throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `Cypher execution failed: ${fields.message}`, error, {
          engine: 'cypher',
        });
      }
      // Every result set is a native handle. Kuzu does not free it on its own, and a handle that
      // outlives the process is freed twice during teardown: the fixture that loads two nodes and
      // closes cleanly still exits 139. So each one is closed, including the discarded results of
      // a multi-statement query, and closed even when reading threw.
      const results = Array.isArray(result) ? result : [result];
      // A statement that ran produced at least one result, so the last element exists; a check
      // here would be a branch no query can reach.
      const single = results[results.length - 1] as KuzuQueryResult;
      try {
        const raw = await single.getAll();
        // A row exists here only when `raw.length > 0`, so the first one is present; a `?? {}`
        // fallback would be a branch no statement can reach.
        const columns = raw.length > 0 ? Object.keys(raw[0] as Record<string, unknown>) : [];
        const rows = raw.map((row) => normalizeValue(row)) as Record<string, GraphValue>[];
        return { columns, rows };
      } finally {
        for (const item of results) item.close();
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await connection.close();
      await database.close();
    },
  };
}

/** Build the DDL that mirrors the fixture's labels and relationship types. */
function cypherSchema(options: CypherEngineOptions): string[] {
  const statements: string[] = [];
  const byLabel = new Map<string, Map<string, unknown[]>>();
  for (const node of options.nodes) {
    for (const label of node.labels) {
      const props = byLabel.get(label) ?? new Map<string, unknown[]>();
      for (const [key, value] of Object.entries(node.props)) {
        const values = props.get(key) ?? [];
        values.push(value);
        props.set(key, values);
      }
      byLabel.set(label, props);
    }
  }
  for (const [label, props] of byLabel) {
    const columns = ['id STRING', ...[...props.entries()].map(([name, values]) => `${name} ${columnType(values)}`)];
    statements.push(`CREATE NODE TABLE ${label}(${columns.join(', ')}, PRIMARY KEY(id))`);
  }
  const seenRel = new Set<string>();
  for (const edge of options.edges) {
    const fromLabel = options.nodes.find((node) => node.id === edge.from)?.labels[0];
    const toLabel = options.nodes.find((node) => node.id === edge.to)?.labels[0];
    if (fromLabel === undefined || toLabel === undefined) continue;
    const key = `${edge.type}:${fromLabel}:${toLabel}`;
    if (seenRel.has(key)) continue;
    seenRel.add(key);
    const extra = edge.props === undefined || Object.keys(edge.props).length === 0
      ? ''
      : `, ${Object.entries(edge.props).map(([name, value]) => `${name} ${columnType([value])}`).join(', ')}`;
    statements.push(`CREATE REL TABLE ${edge.type}(FROM ${fromLabel} TO ${toLabel}${extra})`);
  }
  return statements;
}

/**
 * Run one statement and release its result set.
 *
 * `connection.query` returns a native `QueryResult` even for DDL and for a `CREATE`, and an
 * unreleased one makes the process segfault on exit. Loading the fixture is the busiest writer
 * in this module, so it is also where the leak was largest.
 */
async function runAndRelease(connection: KuzuConnection, statement: string): Promise<void> {
  // Every caller passes one statement, so the driver returns one result set; a multi-statement
  // fixture load is not a shape this function accepts, and its `run()` counterpart is where the
  // array form is handled.
  const result = (await connection.query(statement)) as KuzuQueryResult;
  result.close();
}

/** Create the schema and load every node and edge into Kuzu. */
async function materialize(connection: KuzuConnection, options: CypherEngineOptions): Promise<void> {
  for (const ddl of cypherSchema(options)) await runAndRelease(connection, ddl);
  for (const node of options.nodes) {
    const label = node.labels[0];
    if (label === undefined) continue;
    const names = ['id', ...Object.keys(node.props)];
    const values = [node.id, ...Object.values(node.props)].map(literal);
    await runAndRelease(connection, `CREATE (:${label} {${names.map((name, i) => `${name}: ${values[i]}`).join(', ')}})`);
  }
  for (const edge of options.edges) {
    const fromLabel = options.nodes.find((node) => node.id === edge.from)?.labels[0];
    const toLabel = options.nodes.find((node) => node.id === edge.to)?.labels[0];
    if (fromLabel === undefined || toLabel === undefined) continue;
    // A relationship table declares only the edge's own properties; it has no `id`
    // column, so a fixture's `id` must never be written as a relationship property.
    const props = edge.props === undefined || Object.keys(edge.props).length === 0
      ? ''
      : ` {${Object.entries(edge.props).map(([name, value]) => `${name}: ${literal(value)}`).join(', ')}}`;
    await runAndRelease(
      connection,
      `MATCH (a:${fromLabel} {id: ${literal(edge.from)}}), (b:${toLabel} {id: ${literal(edge.to)}}) CREATE (a)-[:${edge.type}${props}]->(b)`,
    );
  }
}

/** The schema a generated Cypher statement may draw its vocabulary from. */
export function cypherSchemaOf(options: CypherEngineOptions): GraphSchema {
  const labels = new Set<string>();
  const relationships = new Set<string>();
  const properties = new Map<string, boolean>();
  for (const node of options.nodes) {
    for (const label of node.labels) labels.add(label);
    for (const [name, value] of Object.entries(node.props)) {
      properties.set(name, properties.get(name) === true || typeof value === 'number');
    }
  }
  for (const edge of options.edges) relationships.add(edge.type);
  return {
    name: 'cypher-fixture',
    labels: [...labels],
    relationshipTypes: [...relationships],
    properties: [...properties.entries()].map(([name, numeric]) => ({ name, numeric })),
  };
}

/** The ontology schema a generated SPARQL statement may draw its vocabulary from. */
export function ontologySchemaOf(predicates: readonly string[], name = 'ontology-fixture'): OntologySchema {
  return {
    name,
    classes: [],
    predicates: predicates.map((predicate) => ({ name: predicate, numeric: false })),
  };
}
