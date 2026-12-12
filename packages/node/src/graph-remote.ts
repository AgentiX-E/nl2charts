/**
 * Graph ports over HTTP: any SPARQL endpoint, any Cypher endpoint.
 *
 * The engines in `graph-engines.ts` are embedded — they open a store inside the process. That is
 * one deployment, not the only one: a Fuseki, Blazegraph or Neptune instance speaks the SPARQL 1.1
 * Protocol, a Neo4j or Memgraph instance speaks Cypher over HTTP, and neither needs a driver in
 * this package. What both need is the same three things this module provides:
 *
 * 1. **A port, not a driver.** `GraphDbPort` / `OntologyDbPort` are the contracts the rest of the
 *    pipeline already takes, so a remote store is usable everywhere an embedded one is.
 * 2. **The guard, first.** A statement is inspected before the request is built. A refused
 *    statement is refused with zero network traffic — which is a property a test can count.
 * 3. **No product name in the code.** The two response shapes below (a column/row envelope and
 *    Neo4j's transactional shape) are read by shape rather than by which server sent them, so a
 *    backend nobody wrote an adapter for still works if it answers in one of them.
 *
 * What is deliberately *not* here: `cypherUnsupported`'s multi-label refusal. That rule exists
 * because the embedded engines read `(:A:B)` as a union; a server that reads it as an intersection
 * would be punished by it. A refusal that is a fact about one engine belongs where that engine is.
 */
import { isNl2ChartsError, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { GraphDbPort, GraphSchema, OntologyDbPort, OntologySchema, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { assertReadOnly } from './graph-engines.js';
import { graphStatementHead, sparqlProjection } from './statement-guard.js';

/** The slice of `fetch` this module uses, so a test can hand in a function instead of a server. */
export type FetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly ok: boolean; readonly status: number; readonly text: () => Promise<string> }>;

export interface RemoteGraphOptions {
  /** The name this port answers to, in provenance and in an agent's tool output. */
  readonly name: string;
  /** The endpoint a statement is posted to. */
  readonly url: string;
  /** A `fetch` to use. Defaults to the global one; a test passes a counter instead of a socket. */
  readonly fetch?: FetchLike;
  /** Extra request headers — an API key, a tenant, a `User-Agent` a gateway insists on. */
  readonly headers?: Readonly<Record<string, string>>;
  /** How long one statement may take. A store that never answers must not hang a pipeline. */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** The JSON shape both the SPARQL results format and a column envelope are read through. */
type Json = unknown;

/** The `fetch` to use: the caller's, or the runtime's, or a refusal that says which is missing. */
function resolveFetch(provided: FetchLike | undefined): FetchLike {
  if (provided !== undefined) return provided;
  const runtime = (globalThis as { fetch?: unknown }).fetch;
  if (typeof runtime !== 'function') {
    throw toNl2ChartsError(
      'NL2C_E_ENGINE_UNAVAILABLE',
      'this runtime has no fetch: pass one as options.fetch',
      undefined,
      { engine: 'graph-remote' },
    );
  }
  return runtime as FetchLike;
}

/**
 * POST one statement and return its body.
 *
 * A non-2xx answer is a typed failure, not a thrown string: the server's own sentence travels as
 * `detail` because it is the only thing that says *why* — a 400 from a parser and a 400 from an
 * auth proxy read the same otherwise.
 */
async function post(
  transport: FetchLike,
  options: RemoteGraphOptions,
  headers: Readonly<Record<string, string>>,
  body: string,
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const response = await transport(options.url, {
      method: 'POST',
      headers: { ...options.headers, ...headers },
      body,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `${options.name} answered ${response.status}`, undefined, {
        engine: options.name,
        status: response.status,
        detail: text.slice(0, 300),
      });
    }
    return text;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw toNl2ChartsError('NL2C_E_TIMEOUT', `${options.name} did not answer within ${timeoutMs}ms`, error, {
        engine: options.name,
      });
    }
    // A typed error from this module keeps its code; a transport error becomes ENGINE_FAILED.
    if (isNl2ChartsError(error)) throw error;
    throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `${options.name} could not be reached`, error, {
      engine: options.name,
    });
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text: string, name: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `${name} did not answer with JSON`, error, {
      engine: name,
      detail: text.slice(0, 300),
    });
  }
}

/** A SPARQL term as the results format writes it: a value, a kind, and sometimes a datatype. */
interface SparqlTerm {
  readonly type: 'uri' | 'literal' | 'bnode' | string;
  readonly value: string;
  readonly datatype?: string;
}

const NUMERIC_TYPES = new Set([
  'http://www.w3.org/2001/XMLSchema#integer',
  'http://www.w3.org/2001/XMLSchema#int',
  'http://www.w3.org/2001/XMLSchema#decimal',
  'http://www.w3.org/2001/XMLSchema#double',
  'http://www.w3.org/2001/XMLSchema#float',
  'http://www.w3.org/2001/XMLSchema#long',
  'http://www.w3.org/2001/XMLSchema#nonNegativeInteger',
]);

/**
 * A term's value, decoded to the JavaScript type its datatype names.
 *
 * An `xsd:integer` left as a string makes every number downstream a string: the profile it feeds
 * sees a categorical column, the chart recommendation picks a bar of counts, and the answer is
 * wrong in a way no error mentions. So the datatype decides.
 *
 * `xsd:double` spells `"NaN"` and `"INF"`, and `Number()` reads both — but neither survives JSON
 * (`NaN` serializes as `null`) and neither is drawable. They read as `null`, which is what "this
 * row has no value here" means to every consumer downstream; keeping the string `"NaN"` in a
 * column of numbers would be the worse half of the same problem.
 */
function sparqlValue(term: SparqlTerm): unknown {
  if (term.type === 'uri' || term.type === 'bnode') return term.value;
  const datatype = term.datatype;
  if (datatype !== undefined && NUMERIC_TYPES.has(datatype)) {
    const number = Number(term.value);
    return Number.isFinite(number) ? number : null;
  }
  if (datatype === 'http://www.w3.org/2001/XMLSchema#boolean') return term.value === 'true' || term.value === '1';
  return term.value;
}

/** The binding table of a SPARQL JSON result, in the projection's column order. */
function sparqlRows(parsed: Json, query: string, name: string): { columns: string[]; rows: unknown[][] } {
  const body = parsed as { head?: { vars?: unknown }; results?: { bindings?: unknown } };
  const bindings = body.results?.bindings;
  if (!Array.isArray(bindings)) {
    throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `${name} answered without a result table`, undefined, {
      engine: name,
    });
  }
  // The projection names the columns; a binding may omit an unbound variable entirely, and the
  // first row's keys are then a fact about solution order rather than about the query.
  const projected = sparqlProjection(query) ?? [];
  const declared = Array.isArray(body.head?.vars) ? (body.head.vars as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  const columns = projected.length > 0 ? [...projected] : declared;
  const rows = bindings.map((binding) => {
    const row = binding as Record<string, SparqlTerm | undefined>;
    return columns.map((column) => {
      const term = row[column];
      return term === undefined ? null : sparqlValue(term);
    });
  });
  return { columns, rows };
}

const TRIPLE_LINE = /^<([^>]*)>\s+<([^>]*)>\s+(?:<([^>]*)>|"((?:[^"\\]|\\.)*)"(?:@[\w-]+|\^\^<[^>]*>)?)\s*\.\s*$/u;

/**
 * N-Triples as `CONSTRUCT` and `DESCRIBE` answer it.
 *
 * A triple's object is either an IRI or a literal, and a literal here is the lexical form with its
 * language or datatype dropped: the envelope's `triples` is three strings by contract, and a fourth
 * component would be a shape every consumer has to learn. A line that does not parse is skipped
 * rather than guessed at — a store that answers half a document is a store whose answer is partial,
 * and inventing the other half would hide it.
 */
function sparqlTriples(text: string): (readonly [string, string, string])[] {
  const triples: (readonly [string, string, string])[] = [];
  for (const line of text.split('\n')) {
    const match = TRIPLE_LINE.exec(line.trim());
    if (match === null) continue;
    const [, subject, predicate, iriObject, literalObject] = match;
    // The regex matched, so the object is exactly one of an IRI or a literal; the IRI arm wins when
    // both are present, which they never are. A blank-node object (`_:b`) does not match the line at
    // all, so there is no third case to invent a fallback for.
    const object = iriObject ?? (literalObject as string).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    triples.push([subject as string, predicate as string, object]);
  }
  return triples;
}

export interface SparqlHttpOptions extends RemoteGraphOptions {
  /** The vocabulary of the store, which the generator needs before it writes a query. */
  readonly schema: OntologySchema;
}

/**
 * A SPARQL 1.1 Protocol port.
 *
 * `SELECT`/`ASK` ask for `application/sparql-results+json`; `CONSTRUCT`/`DESCRIBE` ask for
 * `application/n-triples`, because the results format has no way to carry a graph. The head is read
 * from the statement rather than from the answer, so an empty graph is not mistaken for an empty
 * table — the same rule the embedded adapter follows, for the same reason.
 */
export function sparqlHttpPort(options: SparqlHttpOptions): OntologyDbPort {
  const transport = resolveFetch(options.fetch);
  return {
    name: options.name,
    schema: options.schema,
    async sparql(query: string): Promise<ResultEnvelope> {
      assertReadOnly(query, 'sparql');
      const head = graphStatementHead(query, 'sparql');
      const graph = head === 'CONSTRUCT' || head === 'DESCRIBE';
      const accept = graph ? 'application/n-triples' : 'application/sparql-results+json';
      const text = await post(
        transport,
        options,
        { 'content-type': 'application/sparql-query', accept },
        query,
      );
      if (graph) return { form: 'triples', columns: [], rows: [], triples: sparqlTriples(text) };
      if (head === 'ASK') {
        const parsed = parseJson(text, options.name) as { boolean?: unknown };
        const value = parsed.boolean === true;
        return { form: 'rows', columns: ['ask'], rows: [[value]] };
      }
      const { columns, rows } = sparqlRows(parseJson(text, options.name), query, options.name);
      return { form: 'rows', columns, rows };
    },
  };
}

export interface CypherHttpOptions extends RemoteGraphOptions {
  /** The vocabulary of the store: labels, relationship types tap into the generator's prompt. */
  readonly schema: GraphSchema;
}

/** The column envelope: two parallel arrays, the shape a plain HTTP query service answers in. */
function columnRows(parsed: Json, name: string): { columns: string[]; rows: unknown[][] } {
  const body = parsed as { columns?: unknown; rows?: unknown };
  if (!Array.isArray(body.columns) || !Array.isArray(body.rows)) {
    throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `${name} answered without columns and rows`, undefined, {
      engine: name,
    });
  }
  return { columns: body.columns.filter((c): c is string => typeof c === 'string'), rows: body.rows as unknown[][] };
}

/** Neo4j's transactional shape: `results[]` each carrying `columns` and `data[].row`. */
function neo4jRows(parsed: Json, name: string): { columns: string[]; rows: unknown[][] } {
  const body = parsed as {
    results?: { columns?: unknown; data?: { row?: unknown }[] }[];
    errors?: { message?: string }[];
  };
  const first = body.results?.[0];
  if (first === undefined) {
    const why = body.errors?.[0]?.message ?? 'no result';
    throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `${name} refused the statement: ${why}`, undefined, {
      engine: name,
      detail: why,
    });
  }
  const columns = Array.isArray(first.columns) ? first.columns.filter((c): c is string => typeof c === 'string') : [];
  const rows = (first.data ?? []).map((datum) => (Array.isArray(datum.row) ? datum.row : []));
  return { columns, rows };
}

/**
 * A Cypher-over-HTTP port, for a server rather than an embedded store.
 *
 * Two shapes are accepted because two are what servers actually answer with: `{columns, rows}` and
 * Neo4j's `{results:[{columns, data:[{row}]}]}`. Reading by shape rather than by server is what
 * lets a backend without an adapter of its own be measured — the alternative is a product name in
 * a `switch`, which is the coupling this module exists to avoid.
 */
export function cypherHttpPort(options: CypherHttpOptions): GraphDbPort {
  const transport = resolveFetch(options.fetch);
  return {
    name: options.name,
    schema: options.schema,
    async cypher(query: string): Promise<ResultEnvelope> {
      assertReadOnly(query, 'cypher');
      const text = await post(transport, options, { 'content-type': 'application/json', accept: 'application/json' }, JSON.stringify({ query }));
      const parsed = parseJson(text, options.name);
      const body = parsed as { results?: unknown };
      const { columns, rows } = Array.isArray(body.results) ? neo4jRows(parsed, options.name) : columnRows(parsed, options.name);
      return { form: 'rows', columns, rows };
    },
  };
}
