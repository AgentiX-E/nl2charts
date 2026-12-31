/**
 * The Neo4j HTTP transport: one statement in, the rows it returned out.
 *
 * The released execution accuracy is defined as "run both queries on the same Neo4j and compare the
 * result sets", so this client is deliberately dumb. It sends the statement the pipeline wrote,
 * unaltered, and reports either the rows or the error code Neo4j gave. Anything cleverer here — a
 * rewrite, a retry, a repair — would be a second, undocumented scorer between the measurement and
 * the engine it claims to measure.
 *
 * Three failure modes are kept apart because a reading must not confuse them: `NL2C_E_ENGINE_FAILED`
 * means the store ran the statement and refused it (a wrong query), `NL2C_E_ENGINE_TIMEOUT` means
 * the statement's own budget expired on a store that did answer, and `NL2C_E_ENGINE_UNREACHABLE`
 * means there was no store to ask (a broken dispatch). A run that folded the last into the first
 * would report 0% accuracy for an outage.
 */
/** One row, with the columns the statement projected. */
export interface Neo4jRow {
  readonly columns: readonly string[];
  readonly cells: readonly unknown[];
}

/** A refusal from the store, carrying the code it used. */
export class Neo4jError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'Neo4jError';
    this.code = code;
  }
}

export interface Neo4jClientOptions {
  /** Origin only, e.g. `http://127.0.0.1:7474`. */
  readonly url: string;
  readonly user?: string;
  readonly password: string;
  readonly database?: string;
  readonly fetch?: typeof globalThis.fetch;
  /** One statement's budget. The released scorer allows 120 s per query; this matches it. */
  readonly timeoutMs?: number;
}

export interface Neo4jClient {
  run(cypher: string, params?: Readonly<Record<string, unknown>>): Promise<Neo4jRow[]>;
}

interface TransactionResponse {
  readonly results?: readonly {
    readonly columns?: readonly string[];
    readonly data?: readonly { readonly row?: readonly unknown[] }[];
  }[];
  readonly errors?: readonly { readonly code?: string; readonly message?: string }[];
}

/**
 * A client for one store.
 *
 * `fetch` is a parameter rather than a global read so the transport can be tested without a server
 * — every decision below (endpoint, auth, body, parsing, error mapping) is otherwise only
 * observable after paying for a runner.
 */
export function createNeo4jClient(options: Neo4jClientOptions): Neo4jClient {
  const base = options.url.replace(/\/+$/, '');
  const database = options.database ?? 'neo4j';
  const doFetch = options.fetch ?? globalThis.fetch;
  const auth = `Basic ${Buffer.from(`${options.user ?? 'neo4j'}:${options.password}`).toString('base64')}`;
  const timeoutMs = options.timeoutMs ?? 120_000;

  return {
    async run(cypher: string, params: Readonly<Record<string, unknown>> = {}): Promise<Neo4jRow[]> {
      let response: Response;
      try {
        response = await doFetch(`${base}/db/${database}/tx/commit`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            statements: [{ statement: cypher, parameters: params, resultDataContents: ['row'] }],
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        // A timeout is the statement's own 120 s budget expiring on a store that did answer; it is
        // a failed question, not a missing store. Anything else means the store was never asked,
        // and naming that a syntax error would turn an outage into an accuracy reading.
        const timedOut = (error as { readonly name?: string }).name === 'TimeoutError';
        throw new Neo4jError(
          timedOut ? 'NL2C_E_ENGINE_TIMEOUT' : 'NL2C_E_ENGINE_UNREACHABLE',
          `${base} did not answer: ${(error as Error).message}`,
        );
      }

      const text = await response.text();
      let body: TransactionResponse;
      try {
        body = JSON.parse(text) as TransactionResponse;
      } catch {
        throw new Neo4jError(
          'NL2C_E_ENGINE_UNREACHABLE',
          `${base} answered HTTP ${response.status} with a body that is not JSON: ${text.slice(0, 200)}`,
        );
      }

      const failure = body.errors?.[0];
      if (failure !== undefined) {
        throw new Neo4jError(failure.code ?? 'Neo.ClientError.General.UnknownError', failure.message ?? 'the store refused the statement');
      }
      const result = body.results?.[0];
      if (result === undefined) {
        throw new Neo4jError(
          'NL2C_E_ENGINE_UNREACHABLE',
          `the response has no results (HTTP ${response.status}): ${text.slice(0, 200)}`,
        );
      }
      const columns = result.columns ?? [];
      return (result.data ?? []).map((row) => ({ columns, cells: row.row ?? [] }));
    },
  };
}
