/**
 * Graph-query engines: SPARQL over a triple store and Cypher over a property-graph store.
 *
 * Both are first-class `Engine` implementations, so a graph statement is a `run()`
 * argument rather than a protocol change: the rest of the pipeline (guard, row cap,
 * timeout, classification, rendering) does not know which dialect produced a row.
 *
 * **Nothing here names a database product at the type level.** A `CypherDriver` is the two
 * constructors every embedded Cypher binding exposes — a database and a connection — and a
 * SPARQL store is the four methods below. The default implementations are adapters, not the
 * only door: `createCypherEngine({ driver })` takes any module with that shape, and a remote
 * backend is a port (`graph-remote.ts`) rather than a driver. That is what makes the product
 * able to run on a store it ships no dependency for.
 *
 * The default Cypher driver is `lbug` (LadybugDB). Kùzu — the project LadybugDB forked — was
 * archived in October 2025 after its company was acquired, so it is no longer a dependency of
 * this package; a caller that still needs it injects `kuzu` as `driver`, and the adapter's
 * shape is the same one it was measured against.
 *
 * Two runtime facts are load-bearing and were found by running the engines, not by
 * reading their types:
 *
 * 1. Oxigraph's WASM store frees with `free()`, not `close()`, and the type definition
 *    omits it — so it is called through a narrow assertion and kept idempotent.
 * 2. An embedded Cypher `query()` returns a `QueryResult` (or an array of them); a single
 *    statement is read with the async `getAll()`. Reading a result synchronously yields no
 *    rows, and leaving a result set unreleased frees it twice at process exit (measured on
 *    Kùzu 0.11.3, kept for LadybugDB because the release path is the same code).
 *
 * Both engines refuse after `close()` with `NL2C_E_ENGINE_UNAVAILABLE` rather than
 * reaching into a freed handle, because a caller that double-closes is a real caller.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { columnKey, foldValue, quoteCypherIdentifier, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Engine, EngineResult, RunOptions } from '@agentix-e/nl2charts-core';
import type {
  GraphSchema,
  OntologyEntity,
  OntologyPredicate,
  OntologySchema,
  RelationshipEnd,
  ResultEnvelope,
  ValueOwner,
  ValueOwners,
} from '@agentix-e/nl2charts-spec';
import { readDriverError } from './engine-error.js';
import { importOptionalDriver } from './optional-driver.js';
import { loadRepairingTruncation, type TailCut } from './rdf-text.js';

/**
 * The truncation policy, re-exported beside the engine that applies it.
 *
 * A caller that reads an archive needs both halves: the engine cuts a document at its last ended
 * statement, and the harness that owns the file wants to say so in its own log. Two entry points
 * would let a caller import the policy and the engine from different versions of the package, which
 * is the drift this repository spends most of its budget on avoiding.
 */
export { isTruncation, loadRepairingTruncation, truncatedTails } from './rdf-text.js';
export type { TailCut } from './rdf-text.js';
import { cypherUnsupported } from './cypher-limits.js';
import {
  describeVerdict,
  graphStatementHead,
  inspectGraphStatement,
  sparqlProjection,
  type GraphDialect,
} from './statement-guard.js';

/** The dialects the guard understands; a statement is inspected against one of them. */
export type { GraphDialect, GraphVerdict } from './statement-guard.js';
export { describeVerdict, inspectGraphStatement } from './statement-guard.js';
// The two shaping functions travel with the engine because a caller that runs a statement outside
// this module — an evaluation harness with a per-statement budget, say — has to turn bindings into
// the same columns and the same rows this engine would, and a second implementation of that shape
// is a second definition of the answer.
export { graphStatementHead, sparqlProjection } from './statement-guard.js';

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
 * An engine result that may carry triples.
 *
 * `EngineResult` is the SQL contract — `columns` and `rows` — and a graph statement is a `run()`
 * argument on the same port. A `CONSTRUCT` has neither: it has triples. Widening `EngineResult`
 * itself would put a graph field on every SQL engine, so the extra shape lives in this subtype
 * and only the graph engines return it.
 */
export interface GraphRunResult extends EngineResult {
  readonly triples?: readonly (readonly [string, string, string])[];
}

/** A graph engine: an `Engine` whose result may be a triple set rather than a binding table. */
export interface GraphEngine extends Engine {
  run(statement: string, options?: RunOptions): Promise<GraphRunResult>;
}

/**
 * Project an engine result onto the port's `ResultEnvelope`.
 *
 * Two shapes travel here. A binding table becomes `form: 'rows'` with one tuple per row, aligned
 * with `columns`. A `CONSTRUCT` or `DESCRIBE` becomes `form: 'triples'` — the only shape that lets
 * the classifier see a graph, because `classifyEnvelope` reads `triples` before it counts columns.
 * Flattening a quad list into a three-column table would answer "a table of subject/predicate/
 * object" to a question that asked for a graph.
 */
export function envelopeOf(result: GraphRunResult): ResultEnvelope {
  const rows = result.rows.map((row) => result.columns.map((column) => row[column]));
  if (result.triples !== undefined) {
    return { form: 'triples', columns: result.columns, rows, triples: result.triples };
  }
  return { form: 'rows', columns: result.columns, rows };
}

const CLOSED_CODE = 'NL2C_E_ENGINE_UNAVAILABLE';

function refuse(message: string, cause?: unknown): never {
  throw toNl2ChartsError(CLOSED_CODE, message, cause, { engine: 'graph' });
}

/**
 * Refuse a statement that is not a single read, before it reaches a driver.
 *
 * This lives in `run` rather than in the caller. The first version documented "a read-only
 * statement the caller has already gated" and no caller gated anything: `CREATE` and
 * `DETACH DELETE` reached a real embedded database and changed it. A guarantee that every caller
 * must remember is not a guarantee, so the gate is unbypassable at the only door there is.
 */
export function assertReadOnly(query: string, dialect: GraphDialect): void {
  const verdict = inspectGraphStatement(query, dialect);
  if (verdict.ok) return;
  throw toNl2ChartsError(
    'NL2C_E_GUARD_REJECTED',
    `refused a ${dialect} statement: ${describeVerdict(verdict)}`,
    undefined,
    // The reason travels as a field, not only inside the sentence: a caller that branches on it
    // should not have to match prose, and the conformance corpus asserts it by name.
    { engine: dialect, reason: verdict.reason, detail: verdict.detail },
  );
}

/** An RDF term as this adapter reads it: only the lexical value travels. */
interface OxigraphTerm {
  readonly value: string;
}

/** One quad, as `CONSTRUCT` and `DESCRIBE` return them. */
interface OxigraphQuad {
  readonly subject: OxigraphTerm;
  readonly predicate: OxigraphTerm;
  readonly object: OxigraphTerm;
}

/** Every shape `Store.query` returns: a boolean, a binding table, or a quad list. */
type OxigraphResult = boolean | Iterable<Map<string, OxigraphTerm>> | Iterable<OxigraphQuad>;

/** The minimal shape of an Oxigraph store this adapter uses. */
interface OxigraphStore {
  load: (data: string, options: { format: string; base_iri?: string }) => void;
  query: (query: string) => OxigraphResult;
  free?: () => void;
}

export interface SparqlEngineOptions {
  /**
   * The graph, as one string per line-oriented record — or, for `ttl`, as the document itself.
   *
   * `nt` and `nq` are line formats, so an array of lines is the natural shape and joining it is
   * lossless. Turtle is not: a prefixed name or a `;` chain spans lines, and an array of lines
   * that each parse alone is a different document. The array is still accepted for `ttl` because
   * the caller may have read the file line by line, and joining it restores the document exactly —
   * what must not happen is a caller handing over lines it has already altered.
   */
  readonly data: readonly string[];
  readonly format?: 'nt' | 'nq' | 'ttl';
  /**
   * Called once when the document had to be cut at its last ended statement.
   *
   * A callback rather than a field on the engine because the fact belongs to the load and the engine
   * is used for thousands of statements: a caller that wants to log it gets it while it happens, and
   * a caller that does not want to know is not handed a field it has to ignore. The count is in the
   * argument, so "this graph is complete" and "this graph is complete up to character N" stay two
   * different sentences — the archive this repository is measured on has a graph that is cut in the
   * middle of its last IRI, and reading it as complete would be a claim its own bytes contradict.
   */
  readonly onTruncated?: (cut: TailCut) => void;
}

/** The parser a format name asks for. A name outside the union cannot reach here. */
const SPARQL_MEDIA_TYPE: Readonly<Record<'nt' | 'nq' | 'ttl', string>> = {
  nt: 'application/n-triples',
  nq: 'application/n-quads',
  ttl: 'text/turtle',
};

/**
 * A SPARQL engine over an in-memory Oxigraph store.
 *
 * The store is loaded once at construction; each `run` executes a read-only statement
 * the caller has already gated. SELECT/CONSTRUCT/DESCRIBE return a binding table keyed
 * by variable; ASK returns a single `ask` boolean row. A parse error is a typed
 * `NL2C_E_ENGINE_FAILED`, never a raw WASM exception.
 */
export async function createSparqlEngine(options: SparqlEngineOptions): Promise<GraphEngine> {
  const oxigraph = (await import('oxigraph')) as unknown as { Store: new () => OxigraphStore };
  let store = new oxigraph.Store();
  // The declared format is the parser the caller asked for, not a hint. It used to be ignored —
  // every store loaded as N-Quads, which parses N-Triples and quads alike — so a fixture that
  // named a graph loaded as a named graph even when the caller said `nt`, and a caller relying on
  // the stricter parser to reject a malformed fixture was relying on nothing. Turtle arrives from
  // a different door: a materialised knowledge graph is written by a store, not by this repository,
  // so the only honest test of it is the parser that store's output is specified against.
  const format = SPARQL_MEDIA_TYPE[options.format ?? 'nq'];
  let attempted = false;
  let cut: TailCut | undefined;
  try {
    // A document that stops in the middle of a statement gets one retry without that statement. The
    // archive this repository is measured on holds such a file, and refusing it whole discarded 62 of
    // 1,034 questions — six percent of the board, silently, because an unscored question is not a
    // wrong one. The policy lives in `rdf-text.ts` beside the two functions that decide when a
    // document is cut and where it may be cut; this call is only where it is applied.
    cut = loadRepairingTruncation(options.data.join('\n'), (document) => {
      // A store that rejected a document is not a store to reuse. Oxigraph commits the statements it
      // read before the cut, so loading the prefix into the same store would count those twice.
      if (attempted) {
        store.free?.();
        store = new oxigraph.Store();
      }
      attempted = true;
      store.load(document, { format, base_iri: 'http://ex/' });
    });
  } catch (error) {
    store.free?.();
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `the SPARQL fixture is not valid ${format}`, error, {
      engine: 'sparql',
    });
  }
  if (cut !== undefined) options.onTruncated?.(cut);

  let closed = false;
  return {
    id: 'sparql-oxigraph',
    dialect: 'sparql',
    streaming: false,
    async run(query: string): Promise<GraphRunResult> {
      if (closed) refuse('the SPARQL engine is closed');
      assertReadOnly(query, 'sparql');
      let raw: OxigraphResult;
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
      // The head decides the shape, not the value: an empty result is `[]` for a `SELECT` and for
      // a `CONSTRUCT` alike, so guessing from the payload would report an empty graph as an empty
      // table. Every branch below is reached by its own head word.
      const head = graphStatementHead(query, 'sparql');
      if (head === 'CONSTRUCT' || head === 'DESCRIBE') {
        const triples = [...(raw as Iterable<OxigraphQuad>)].map(
          (quad) => [quad.subject.value, quad.predicate.value, quad.object.value] as const,
        );
        return { columns: [], rows: [], triples };
      }
      // Columns come from the projection, then from whatever a row binds beyond it. A solution
      // omits a variable it leaves unbound, so the first row's keys are a fact about solution
      // order; the projection is the only place that names a column unconditionally.
      const columns = [...(sparqlProjection(query) ?? [])];
      const known = new Set(columns);
      const rows: Record<string, GraphValue>[] = [];
      for (const binding of raw as Iterable<Map<string, OxigraphTerm>>) {
        const row: Record<string, GraphValue> = {};
        for (const [variable, term] of binding) {
          row[variable] = term.value;
          if (!known.has(variable)) {
            known.add(variable);
            columns.push(variable);
          }
        }
        rows.push(row);
      }
      for (const row of rows) {
        for (const column of columns) {
          if (!(column in row)) row[column] = null;
        }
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

/**
 * The slice of a Cypher result set this module uses.
 *
 * `close` is in the shape because the binding's own `.d.ts` declares it and because leaving a
 * result set unreleased is not a leak of bytes: the native destructor runs twice at process exit
 * and the process dies with SIGSEGV. A fixture that only reads never showed it, which is why the
 * type was silently wrong until a write was measured.
 */
export interface CypherQueryResult {
  getAll: () => Promise<Record<string, unknown>[]>;
  close: () => void;
}

/** A Cypher connection: one statement in, one result (or a result per statement) out. */
export interface CypherConnection {
  query: (query: string) => Promise<CypherQueryResult | CypherQueryResult[]>;
  close: () => Promise<void>;
  /**
   * Optional prepared-statement path. When a binding exposes both, the fixture loader batches node
   * inserts through `UNWIND $rows` parameters and edge inserts through CSV `COPY`; a binding without
   * them keeps the statement-per-batch path.
   */
  prepare?: (statement: string) => Promise<unknown>;
  execute?: (statement: unknown, params?: Record<string, unknown>) => Promise<CypherQueryResult | CypherQueryResult[]>;
}

/** A Cypher database handle; `:memory:` is the constructor argument an embedded store takes. */
export interface CypherDatabase {
  close: () => Promise<void>;
}

/**
 * The two constructors an embedded Cypher binding has to expose.
 *
 * This is the whole coupling: two names and five methods. Every openCypher binding surveyed for
 * this adapter — Kùzu 0.11, LadybugDB 0.14, and the drivers written for both — has exactly this
 * shape, because LadybugDB is a fork of Kùzu and kept its binding. A backend that does not (a
 * server, a Bolt client) is a port instead: see `graph-remote.ts`, which speaks HTTP and needs
 * no driver at all.
 *
 * `id` is only used to name the engine in provenance; the adapter never branches on it.
 */
export interface CypherDriver {
  readonly Database: new (path: string) => CypherDatabase;
  readonly Connection: new (database: CypherDatabase) => CypherConnection;
  readonly id?: string;
}

/** The driver this package ships an adapter for, and the archived one a caller may still inject. */
export const CYPHER_DRIVERS = ['ladybug', 'kuzu'] as const;
export type CypherDriverName = (typeof CYPHER_DRIVERS)[number];

/**
 * Load an embedded Cypher driver by name.
 *
 * `ladybug` is the default because Kùzu was archived in October 2025: shipping a dependency on an
 * unmaintained native engine is a security decision, not a neutral one, and a fork that fixed
 * vulnerabilities is the maintained half of the same code. `kuzu` stays loadable *by name* so a
 * measurement taken against it can be reproduced without this package depending on it — the
 * import fails with `NL2C_E_ENGINE_UNAVAILABLE` and a sentence that says which package to install,
 * rather than a module-not-found from three frames down.
 */
export async function loadCypherDriver(name: CypherDriverName = 'ladybug'): Promise<CypherDriver> {
  const specifier = name === 'ladybug' ? 'lbug' : 'kuzu';
  const loaded = await importOptionalDriver<CypherDriver>(specifier, 'cypher', `the ${name} Cypher driver`);
  return { Database: loaded.Database, Connection: loaded.Connection, id: name };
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
  /**
   * The property that addresses a node, when the fixture has one.
   *
   * A loaded graph has no primary key: a node is identified by the adapter's own `__key`, which
   * never appears in a query. The business identifier — LDBC's `pid` — is a column like any other, and
   * nothing in the data says which one it is. Naming it here is what lets the schema it produces
   * carry that fact to the generator, rather than a pipeline guessing from the column's spelling.
   */
  readonly identifierProperty?: string;
  /**
   * The binding to load the fixture into. Defaults to `loadCypherDriver('ladybug')`.
   *
   * Passing one is how a host runs on a store this package does not depend on, and how a
   * measurement replays on the engine it was taken on.
   */
  readonly driver?: CypherDriver;
}

/**
 * Infer a column type from the first defined value across the fixture.
 *
 * A list is a column type, not a string: the released CypherBench archive stores `owners` and
 * `aliases` as lists, and inferring `STRING` for them made every query that reads one fail at bind
 * with "has data type STRING but LIST was expected". An empty list is still a list — its element
 * type is unknown, and `STRING[]` is the type that accepts every value a later row can add.
 */
function columnType(values: readonly unknown[]): string {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'number') return Number.isInteger(value) ? 'INT64' : 'DOUBLE';
    if (typeof value === 'boolean') return 'BOOL';
    if (Array.isArray(value)) return `${columnType(value)}[]`;
    return 'STRING';
  }
  return 'STRING';
}

/**
 * A value as a Cypher literal, with the two characters the grammar treats as syntax neutralized.
 *
 * The escaping used to be SQL's `''`, which Cypher does not read: `'a''b'` is a parser exception.
 * And a backslash is an escape character here, so `C:\temp` was stored as `C:temp` — the quote
 * failed loudly and the backslash failed silently, which is the worse half. Backslash is escaped
 * first, so the escape it introduces is not doubled by the quote pass.
 */
function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  // A list is written as a list. `String(['a','b'])` produced `'a,b'` — one string where the column
  // is a list of two, which the engine then refused at insert or, worse, accepted for a `STRING`
  // column that had been inferred from an earlier row.
  if (Array.isArray(value)) return `[${value.map(literal).join(', ')}]`;
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * A Cypher engine over an in-memory store.
 *
 * The fixture is materialized into node and relationship tables once, then `run`
 * executes a read-only statement the caller has already gated. A query returns one
 * `QueryResult`; reading it with the async `getAll()` is what yields rows. Values are
 * normalized so a BigInt id becomes a JSON-safe number or string.
 *
 * The store is whatever the driver opens; `:memory:` is what this adapter asks for, so nothing
 * is written to disk and two engines cannot see each other's fixture.
 */
export async function createCypherEngine(options: CypherEngineOptions): Promise<GraphEngine> {
  const driver = options.driver ?? (await loadCypherDriver('ladybug'));
  const database = new driver.Database(':memory:');
  const connection = new driver.Connection(database);

  const plan = cypherPlan(options);
  try {
    await materialize(connection, options, plan);
  } catch (error) {
    await connection.close();
    await database.close();
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'the Cypher fixture could not be loaded', error, {
      engine: 'cypher',
    });
  }

  let closed = false;
  // The id is provenance, not a branch: a host that injects its own binding sees its own name in
  // the span and nothing else changes. `cypher-ladybug` is the shipped default.
  const engineId = driver.id === undefined || driver.id === 'ladybug' ? 'cypher-ladybug' : `cypher-${driver.id}`;
  return {
    id: engineId,
    dialect: 'cypher',
    streaming: false,
    async run(query: string): Promise<GraphRunResult> {
      if (closed) refuse('the Cypher engine is closed');
      assertReadOnly(query, 'cypher');
      const unsupported = cypherUnsupported(query);
      if (unsupported !== undefined) {
        throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', unsupported.message, undefined, {
          engine: 'cypher',
          construct: unsupported.construct,
        });
      }
      let result: CypherQueryResult | CypherQueryResult[];
      try {
        result = await connection.query(query);
      } catch (error) {
        const fields = readDriverError(error);
        throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `Cypher execution failed: ${fields.message}`, error, {
          engine: 'cypher',
        });
      }
      // Every result set is a native handle. The engine does not free it on its own, and a handle that
      // outlives the process is freed twice during teardown: the fixture that loads two nodes and
      // closes cleanly still exits 139. So each one is closed, including the discarded results of
      // a multi-statement query, and closed even when reading threw.
      const results = Array.isArray(result) ? result : [result];
      // A statement that ran produced at least one result, so the last element exists; a check
      // here would be a branch no query can reach.
      const single = results[results.length - 1] as CypherQueryResult;
      try {
        const raw = await single.getAll();
        // A row exists here only when `raw.length > 0`, so the first one is present; a `?? {}`
        // fallback would be a branch no statement can reach.
        const columns = raw.length > 0 ? Object.keys(raw[0] as Record<string, unknown>) : [];
        const rows = raw.map((row) => normalizeValue(row)) as Record<string, GraphValue>[];
        return { columns, rows };
      } catch (error) {
        // Reading is where a native engine can still fail — it has executed the statement and is
        // streaming rows — so an untyped throw here would reach the caller as an Error from no
        // layer in particular, outside the code set every refusal is mapped through. Found by a
        // driver fake whose `getAll()` rejected: the query path was typed and this one was not.
        const fields = readDriverError(error);
        throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `Cypher result could not be read: ${fields.message}`, error, {
          engine: 'cypher',
        });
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

/**
 * The column that addresses a node inside the engine.
 *
 * Not `id`. A loaded graph's key is the adapter's own bookkeeping — `edges` address nodes by it, and
 * a query never needs it — while `id` is a column real fixtures declare: LDBC spells its identifier
 * `ID`, and `RETURN p.id` is the most common projection a Text2Cypher corpus contains. When the key
 * was spelled `id`, the two meanings collided and a fixture with an `id` property was refused at the
 * load with "Duplicated column name: id" — a sentence about a column the caller wrote once. The name
 * below is one no data declares, so a fixture's `id` is a property like any other.
 */
const NODE_KEY = '__key';

/** Build the DDL that mirrors the fixture's labels and relationship types. */
/**
 * Refuse a fixture the adapter cannot name, before the engine sees it.
 *
 * Both refusals are about one thing: the adapter adds one column of its own, and the fixture's
 * labels and properties are names a caller wrote in whatever language their data is in. An
 * embedded engine's answer to a collision or a stray backtick is a binder or parser sentence about
 * a column, which is a true sentence and an unhelpful one — it does not say which node, and the
 * node is the thing the caller wrote.
 */
function assertNameable(options: CypherEngineOptions): void {
  for (const node of options.nodes) {
    // The engine compares column names without case, so `__KEY` collides with the adapter's `__key` just
    // as `__key` does — and the engine's answer is "Duplicated column name: __KEY", a sentence about
    // a column that does not name the node.
    const colliding = Object.keys(node.props).find((name) => name.toLowerCase() === NODE_KEY);
    if (colliding !== undefined) {
      throw toNl2ChartsError(
        'NL2C_E_INVALID_INPUT',
        `node ${node.id} declares a property named ${colliding}, which collides with the key the adapter adds to address nodes (the engine compares column names without case)`,
        undefined,
        { engine: 'cypher', node: node.id, property: colliding },
      );
    }
    for (const label of node.labels) quoteCypherIdentifier(label);
    for (const name of Object.keys(node.props)) quoteCypherIdentifier(name);
  }
  for (const edge of options.edges) {
    quoteCypherIdentifier(edge.type);
    for (const name of Object.keys(edge.props ?? {})) quoteCypherIdentifier(name);
  }
}

/** One column of a generated table: its property name and inferred engine type. */
interface CypherPlanColumn {
  readonly name: string;
  readonly type: string;
}

interface CypherPlanNodeTable {
  readonly label: string;
  readonly columns: readonly CypherPlanColumn[];
}

interface CypherPlanRelTable {
  readonly type: string;
  readonly pairs: readonly { readonly from: string; readonly to: string }[];
  readonly columns: readonly CypherPlanColumn[];
}

interface CypherPlan {
  readonly statements: string[];
  readonly nodes: readonly CypherPlanNodeTable[];
  readonly rels: readonly CypherPlanRelTable[];
}

/** Track the first non-null value of a property, which is all `columnType` needs and all the plan keeps. */
function observeValue(seen: Map<string, unknown>, name: string, value: unknown): void {
  if (!seen.has(name)) seen.set(name, null);
  if (value !== null && value !== undefined && seen.get(name) === null) seen.set(name, value);
}

/** The schema statements and the column lists the bulk loader writes rows against. */
function cypherPlan(options: CypherEngineOptions): CypherPlan {
  assertNameable(options);
  const statements: string[] = [];
  const nodes: CypherPlanNodeTable[] = [];
  const byLabel = new Map<string, Map<string, unknown>>();
  for (const node of options.nodes) {
    for (const label of node.labels) {
      const props = byLabel.get(label) ?? new Map<string, unknown>();
      for (const [key, value] of Object.entries(node.props)) observeValue(props, key, value);
      byLabel.set(label, props);
    }
  }
  for (const [label, props] of byLabel) {
    const columns: CypherPlanColumn[] = [
      { name: NODE_KEY, type: 'STRING' },
      ...[...props.entries()].map(([name, value]) => ({ name, type: columnType([value]) })),
    ];
    nodes.push({ label, columns });
    statements.push(
      `CREATE NODE TABLE ${quoteCypherIdentifier(label)}(${columns
        .map((column) => `${quoteCypherIdentifier(column.name)} ${column.type}`)
        .join(', ')}, PRIMARY KEY(${quoteCypherIdentifier(NODE_KEY)}))`,
    );
  }
  // One table per relationship *type*, a clause per endpoint pair: a type joining two label pairs
  // had its second `CREATE` refused ("Table … already exists"), so a legal graph would not load.
  //
  // The property columns are the **union** of the properties the type's edges carry. Refusing a
  // type whose edges disagree was the earlier rule, and it was wrong for the data this adapter has
  // to load: CypherBench's released archive stores `playsFor` edges with `start_year`/`end_year` on
  // some and no properties at all on others, so one type legitimately declares several property
  // sets. A table wide enough for all of them, written per edge, holds exactly that — an edge
  // without a property reads as null, which is what the edge says.
  const firstLabelOf = new Map<string, string | undefined>();
  for (const node of options.nodes) {
    if (!firstLabelOf.has(node.id)) firstLabelOf.set(node.id, node.labels[0]);
  }
  const byRel = new Map<string, { pairs: Map<string, { from: string; to: string }>; props: Map<string, unknown> }>();
  for (const edge of options.edges) {
    const from = firstLabelOf.get(edge.from);
    const to = firstLabelOf.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const entry = byRel.get(edge.type) ?? { pairs: new Map(), props: new Map() };
    for (const [name, value] of Object.entries(edge.props ?? {})) observeValue(entry.props, name, value);
    entry.pairs.set(`${from}\u0000${to}`, { from, to });
    byRel.set(edge.type, entry);
  }
  const rels: CypherPlanRelTable[] = [];
  for (const [type, entry] of byRel) {
    const pairs = [...entry.pairs.values()];
    const columns: CypherPlanColumn[] = [...entry.props.entries()].map(([name, value]) => ({
      name,
      type: columnType([value]),
    }));
    rels.push({ type, pairs, columns });
    const pairClause = pairs.map((pair) => `FROM ${quoteCypherIdentifier(pair.from)} TO ${quoteCypherIdentifier(pair.to)}`).join(', ');
    const extra = columns.length === 0
      ? ''
      : `, ${columns.map((column) => `${quoteCypherIdentifier(column.name)} ${column.type}`).join(', ')}`;
    statements.push(`CREATE REL TABLE ${quoteCypherIdentifier(type)}(${pairClause}${extra})`);
  }
  return { statements, nodes, rels };
}

/**
 * Run one statement and release its result set.
 *
 * `connection.query` returns a native `QueryResult` even for DDL and for a `CREATE`, and an
 * unreleased one makes the process segfault on exit. Loading the fixture is the busiest writer
 * in this module, so it is also where the leak was largest.
 */
async function runAndRelease(connection: CypherConnection, statement: string): Promise<void> {
  // Every caller passes one statement, so the driver returns one result set; a multi-statement
  // fixture load is not a shape this function accepts, and its `run()` counterpart is where the
  // array form is handled.
  const result = (await connection.query(statement)) as CypherQueryResult;
  result.close();
}

/** Release every result set a prepared execute returned. */
function releaseResults(result: CypherQueryResult | CypherQueryResult[]): void {
  for (const item of Array.isArray(result) ? result : [result]) item.close();
}

/** CSV quoting: always quoted, internal quotes doubled, newlines kept (COPY uses PARALLEL=FALSE). */
function csvField(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** One scalar value in a relationship CSV; an absent value is an empty field (NULL). */
function csvScalar(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return csvField(value);
  return String(value);
}

/** A single-quoted Cypher string literal for COPY options and file paths. */
function cypherString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Whether a value binds directly as a prepared-statement parameter (scalars and plain lists). */
function isBulkParam(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.every(isBulkParam);
  return false;
}

/**
 * Whether the bulk path can represent this fixture: the connection must expose prepare/execute, and
 * edge properties must be scalars because relationship COPY reads a CSV column per property.
 *
 * The embedded binding (lbug 0.14.3) encodes an integral JavaScript number as INT64 even when the
 * parameter struct field is DOUBLE, so a value like 20 in a DOUBLE parameter slot is read back as
 * the subnormal bit pattern 1e-322 — measured, not inferred. The bulk loader therefore declines a
 * fixture where a DOUBLE-typed column holds an integral value and the literal-pattern path loads it
 * instead; a fixture whose doubles are all fractional still uses the bulk path.
 */
function canBulkLoad(connection: CypherConnection, options: CypherEngineOptions, plan: CypherPlan): boolean {
  if (typeof connection.prepare !== 'function' || typeof connection.execute !== 'function') return false;
  for (const node of options.nodes) {
    for (const value of Object.values(node.props)) if (!isBulkParam(value)) return false;
  }
  for (const edge of options.edges) {
    for (const value of Object.values(edge.props ?? {})) {
      if (Array.isArray(value) || (value !== null && typeof value === 'object')) return false;
    }
  }
  for (const table of plan.nodes) {
    const doubles = table.columns.filter((column) => column.type === 'DOUBLE').map((column) => column.name);
    if (doubles.length === 0) continue;
    for (const node of options.nodes) {
      if (!node.labels.includes(table.label)) continue;
      for (const name of doubles) {
        const value = node.props[name];
        if (typeof value === 'number' && Number.isInteger(value)) return false;
      }
    }
  }
  return true;
}

const NODE_ROWS_PER_EXECUTE = 500;

/**
 * A value of the declared column type used only to type the leading synthetic row.
 *
 * The embedded binding infers the parameter struct's field types from the first row of the list,
 * and a `null` there becomes a vector of `ANY`, which the engine refuses at binding time. The
 * leading row is filtered out before the CREATE, so its value is never stored; it only makes each
 * field's type concrete for the rows that follow. A list needs one element because an empty list
 * leaves the element type unresolved.
 */
function bulkPlaceholder(type: string): unknown {
  if (type.endsWith('[]')) return [bulkPlaceholder(type.slice(0, -2))];
  if (type === 'INT64') return 0;
  if (type === 'DOUBLE') return 0.5;
  if (type === 'BOOL') return false;
  return '';
}

/**
 * Load a fixture through the engine's bulk interfaces.
 *
 * The per-statement CREATE path is fine for test fixtures and scales badly for a released graph:
 * each pattern costs about 130 KB of resident native memory in the embedded engine and one query
 * per row is millions of round trips (`politics`: 885k nodes, 1.5M edges). Two bulk shapes replace
 * that: nodes through one prepared `UNWIND $rows AS row CREATE (...)` per label with 500 rows per
 * execute, and relationships through a `COPY` from a temporary CSV per endpoint pair. Both keep the
 * store's memory bounded by the data rather than by the number of patterns.
 */
async function materializeBulk(
  connection: CypherConnection,
  options: CypherEngineOptions,
  plan: CypherPlan,
  firstLabelOf: ReadonlyMap<string, string | undefined>,
): Promise<void> {
  const prepare = connection.prepare as (statement: string) => Promise<unknown>;
  const execute = connection.execute as (
    statement: unknown,
    params?: Record<string, unknown>,
  ) => Promise<CypherQueryResult | CypherQueryResult[]>;
  for (const table of plan.nodes) {
    const columns = table.columns;
    const assignments = columns
      .map((column, index) => `${quoteCypherIdentifier(column.name)}: row.c${String(index)}`)
      .join(', ');
    const statement =
      `UNWIND $rows AS row WITH row WHERE NOT row.s ` +
      `CREATE (n:${quoteCypherIdentifier(table.label)} {${assignments}})`;
    const prepared = await prepare.call(connection, statement);
    const placeholder: Record<string, unknown> = { s: true };
    columns.forEach((column, index) => {
      placeholder[`c${String(index)}`] = bulkPlaceholder(column.type);
    });
    let rows: Record<string, unknown>[] = [];
    const flush = async (): Promise<void> => {
      if (rows.length === 0) return;
      const result = await execute.call(connection, prepared, { rows: [placeholder, ...rows] });
      releaseResults(result);
      rows = [];
    };
    for (const node of options.nodes) {
      if (!node.labels.includes(table.label)) continue;
      const row: Record<string, unknown> = { s: false };
      columns.forEach((column, index) => {
        if (index === 0) {
          row[`c${String(index)}`] = node.id;
          return;
        }
        const value = node.props[column.name];
        row[`c${String(index)}`] = value === undefined ? null : value;
      });
      rows.push(row);
      if (rows.length >= NODE_ROWS_PER_EXECUTE) await flush();
    }
    await flush();
  }
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-cypher-'));
  try {
    let fileIndex = 0;
    for (const table of plan.rels) {
      for (const pair of table.pairs) {
        const lines: string[] = [];
        for (const edge of options.edges) {
          if (edge.type !== table.type) continue;
          if (firstLabelOf.get(edge.from) !== pair.from || firstLabelOf.get(edge.to) !== pair.to) continue;
          const fields = [csvField(edge.from), csvField(edge.to)];
          const props = edge.props as Readonly<Record<string, string | number | boolean | null | undefined>> | undefined;
          for (const column of table.columns) fields.push(csvScalar(props?.[column.name]));
          lines.push(fields.join(','));
        }
        if (lines.length === 0) continue;
        const file = join(directory, `${String(fileIndex)}.csv`);
        fileIndex += 1;
        writeFileSync(file, `${lines.join('\n')}\n`);
        const copyOptions = [
          ...(table.pairs.length > 1 ? [`FROM=${cypherString(pair.from)}`, `TO=${cypherString(pair.to)}`] : []),
          'PARALLEL=FALSE',
        ].join(', ');
        await runAndRelease(
          connection,
          `COPY ${quoteCypherIdentifier(table.type)} FROM ${cypherString(file)} (${copyOptions})`,
        );
        rmSync(file, { force: true });
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * How many patterns one CREATE/MATCH statement carries on the fallback path.
 *
 * The fallback runs for bindings without prepare/execute and for fixtures whose edge properties
 * contain lists, which the relationship CSV loader cannot encode. It keeps the batched shape and
 * the map lookup above the quadratic version the first probe hit.
 */
const NODE_PATTERNS_PER_CREATE = 200;
const EDGE_PATTERNS_PER_CREATE = 100;

/** The batched statement path: one CREATE per up-to-200 nodes, one MATCH/CREATE per 100 edges. */
async function materializeByPatterns(
  connection: CypherConnection,
  options: CypherEngineOptions,
  firstLabelOf: ReadonlyMap<string, string | undefined>,
): Promise<void> {
  let nodePatterns: string[] = [];
  const flushNodes = async (): Promise<void> => {
    if (nodePatterns.length === 0) return;
    await runAndRelease(connection, `CREATE ${nodePatterns.join(', ')}`);
    nodePatterns = [];
  };
  let nodeIndex = 0;
  for (const node of options.nodes) {
    const names = [NODE_KEY, ...Object.keys(node.props)].map(quoteCypherIdentifier);
    const values = [node.id, ...Object.values(node.props)].map(literal);
    const props = names.map((name, i) => `${name}: ${values[i]}`).join(', ');
    // Every label, not just the first. Inserting under `labels[0]` created the second table and
    // left it empty, so a fixture that said "this node is a Capital" answered `MATCH (n:Capital)`
    // with 0 — a silent data loss, which is the worst shape a fixture bug can take because every
    // number downstream is a confident answer about a graph that does not exist.
    for (const label of node.labels) {
      nodeIndex += 1;
      nodePatterns.push(`(n${String(nodeIndex)}:${quoteCypherIdentifier(label)} {${props}})`);
      if (nodePatterns.length >= NODE_PATTERNS_PER_CREATE) await flushNodes();
    }
  }
  await flushNodes();

  let matchPatterns: string[] = [];
  let createPatterns: string[] = [];
  const flushEdges = async (): Promise<void> => {
    if (createPatterns.length === 0) return;
    await runAndRelease(connection, `MATCH ${matchPatterns.join(', ')} CREATE ${createPatterns.join(', ')}`);
    matchPatterns = [];
    createPatterns = [];
  };
  let edgeIndex = 0;
  for (const edge of options.edges) {
    const fromLabel = firstLabelOf.get(edge.from);
    const toLabel = firstLabelOf.get(edge.to);
    if (fromLabel === undefined || toLabel === undefined) continue;
    // A relationship table declares only the edge's own properties; it has no key
    // column, so a fixture's `__key` must never be written as a relationship property.
    const props = edge.props === undefined || Object.keys(edge.props).length === 0
      ? ''
      : ` {${Object.entries(edge.props).map(([name, value]) => `${quoteCypherIdentifier(name)}: ${literal(value)}`).join(', ')}}`;
    edgeIndex += 1;
    const from = `a${String(edgeIndex)}`;
    const to = `b${String(edgeIndex)}`;
    matchPatterns.push(
      `(${from}:${quoteCypherIdentifier(fromLabel)} {${quoteCypherIdentifier(NODE_KEY)}: ${literal(edge.from)}}), ` +
        `(${to}:${quoteCypherIdentifier(toLabel)} {${quoteCypherIdentifier(NODE_KEY)}: ${literal(edge.to)}})`,
    );
    createPatterns.push(`(${from})-[:${quoteCypherIdentifier(edge.type)}${props}]->(${to})`);
    if (createPatterns.length >= EDGE_PATTERNS_PER_CREATE) await flushEdges();
  }
  await flushEdges();
}

/** Create the schema and load every node and edge into the store. */
async function materialize(connection: CypherConnection, options: CypherEngineOptions, plan: CypherPlan): Promise<void> {
  for (const ddl of plan.statements) await runAndRelease(connection, ddl);
  // The endpoint is the node's *first* label: a relationship has one start and one end in the store,
  // and a node materialized under two labels has two rows. Naming the first is the documented
  // choice, and it is the reason a multi-label node is an addressable node twice but an edge
  // endpoint once. First occurrence wins, exactly as `.find` did, without the linear search.
  const firstLabelOf = new Map<string, string | undefined>();
  for (const node of options.nodes) {
    if (!firstLabelOf.has(node.id)) firstLabelOf.set(node.id, node.labels[0]);
  }
  if (canBulkLoad(connection, options, plan)) {
    await materializeBulk(connection, options, plan, firstLabelOf);
    return;
  }
  await materializeByPatterns(connection, options, firstLabelOf);
}

export function cypherSchemaOf(options: CypherEngineOptions): GraphSchema {
  const labels = new Set<string>();
  const relationships = new Set<string>();
  const properties = new Map<string, { numeric: boolean; labels: Set<string> }>();
  for (const node of options.nodes) {
    for (const label of node.labels) labels.add(label);
    for (const [name, value] of Object.entries(node.props)) {
      const entry = properties.get(name) ?? { numeric: false, labels: new Set<string>() };
      entry.numeric = entry.numeric || typeof value === 'number';
      // The labels this property was actually seen on. The first version dropped them, so a
      // generated DDL said every table had every column — a false description of the fixture that
      // a model reads as schema and writes against.
      for (const label of node.labels) entry.labels.add(label);
      properties.set(name, entry);
    }
  }
  // The ends of every relationship type, as the fixture loaded them. The adapter has already
  // grouped edges into one table per (type, from-label, to-label), so this is the same
  // decomposition read back — and it is what lets the DDL say `KNOWS` runs Person → Person
  // instead of claiming the first two labels of the schema, which is what it used to say.
  const labelOf = new Map(options.nodes.map((node) => [node.id, node.labels[0]]));
  const ends = new Map<string, RelationshipEnd>();
  for (const edge of options.edges) {
    relationships.add(edge.type);
    const from = labelOf.get(edge.from);
    const to = labelOf.get(edge.to);
    // An edge whose endpoint is not a node is dropped by the loader as well, so a schema that
    // named its ends would describe a table that was never created.
    if (from === undefined || to === undefined) continue;
    ends.set(`${edge.type}\u0000${from}\u0000${to}`, { type: edge.type, from, to });
  }
  return {
    name: 'cypher-fixture',
    labels: [...labels],
    relationshipTypes: [...relationships],
    properties: [...properties.entries()].map(([name, entry]) => ({
      name,
      numeric: entry.numeric,
      labels: [...entry.labels].sort(),
    })),
    // Absent rather than empty when the fixture declares no edges: a schema is a statement about
    // what the store holds, and `relationshipEnds: []` would claim there are none.
    ...(ends.size === 0 ? {} : { relationshipEnds: [...ends.values()] }),
    // Same rule for the identifier: a fixture that names none says nothing about addresses, which
    // is different from saying that no column is one.
    ...(options.identifierProperty === undefined ? {} : { identifierProperties: [options.identifierProperty] }),
  };
}

/** The ontology schema a generated SPARQL statement may draw its vocabulary from. */
export function ontologySchemaOf(
  predicates: readonly (string | OntologyPredicate)[],
  name = 'ontology-fixture',
  entities: readonly OntologyEntity[] = [],
  classes: readonly string[] = [],
): OntologySchema {
  return {
    name,
    classes,
    // A bare string is a predicate the caller knows the name of and nothing else about, which is
    // the normal case for an endpoint whose update frequency makes an exact schema stale.
    predicates: predicates.map((predicate) => (typeof predicate === 'string' ? { name: predicate, numeric: false } : predicate)),
    // Absent rather than empty when the caller declares none: a schema is also a statement about
    // what the store holds, and `entities: []` would claim it holds no individuals.
    ...(entities.length === 0 ? {} : { entities }),
  };
}

/**
 * The values a schema's text columns hold, read from the store once and answered from memory.
 *
 * The other half of a schema, and the half a prompt cannot carry: a schema says `Director` has a
 * `fullName`, only the store says that `'Mira Kestrel'` is one and not an `Actor.stageName`.
 *
 * Scanned per `(label, column)` because the question is per column. `limit` is one above what the
 * caller accepts, so a column reaching it is marked `capped` rather than reported complete — a
 * capped column's silence means nothing, which is what stops a rewrite resting on what it never
 * read. Numeric columns are skipped: a number names no entity.
 *
 * The default is exported because the caller that measures a reading has to *state* it: an index
 * read to 5,000 values and one read to 50,000 are two pieces of evidence, and an artifact that
 * names neither cannot be dispatched again. It is also the number that decides whether the widest
 * column in a graph — the one constants are usually bound to — is readable at all: the released
 * `politics` graph holds 522,054 distinct `Politician.name` values.
 */
export const VALUE_SCAN_LIMIT = 5000;

export async function valueOwnersOf(
  engine: Pick<GraphEngine, 'run'>,
  schema: GraphSchema,
  options: { readonly limit?: number } = {},
): Promise<ValueOwners> {
  const limit = options.limit ?? VALUE_SCAN_LIMIT;
  const at = new Map<string, ValueOwner[]>();
  // The same scan, keyed by the fold of each value: a constant the question capitalises and the
  // store does not is the same value, and which spelling a database compares equal is a fact about
  // the database. Two spellings under one fold stay two entries — 'Apple' and 'apple' can both be in
  // a column, and a caller that saw one of them would be picking a value rather than finding it.
  const spelled = new Map<string, string[]>();
  const capped = new Set<string>();
  for (const label of schema.labels) {
    for (const { name, numeric, labels } of schema.properties) {
      if (numeric || labels?.includes(label) === false) continue;
      const column = quoteCypherIdentifier(name);
      const { rows } = await engine.run(
        `MATCH (n:${quoteCypherIdentifier(label)}) WHERE n.${column} IS NOT NULL RETURN DISTINCT n.${column} AS value LIMIT ${limit + 1}`,
      );
      if (rows.length > limit) {
        capped.add(columnKey(label, name));
        continue;
      }
      for (const row of rows) {
        const value = (row as Record<string, unknown>)['value'];
        if (typeof value !== 'string') continue;
        at.set(value, [...(at.get(value) ?? []), { label, property: name }]);
        const key = foldValue(value);
        const texts = spelled.get(key) ?? [];
        if (!texts.includes(value)) texts.push(value);
        spelled.set(key, texts);
      }
    }
  }
  return { at, spelled, capped };
}
