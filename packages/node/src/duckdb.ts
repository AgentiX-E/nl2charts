import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Engine, EngineResult } from '@agentix-e/nl2charts-core';
import { readDriverError } from './engine-error.js';
import { importOptionalDriver } from './optional-driver.js';
import { fromDuckDbRow } from './values.js';

export interface DuckDbOptions {
  /** File path or ':memory:'. */
  readonly path?: string;
  readonly readOnly?: boolean;
}

/** The one entry point of the native binding this adapter uses. */
interface DuckDbModule {
  readonly DuckDBInstance: {
    create: (
      path: string,
      config?: Readonly<Record<string, string>>,
    ) => Promise<{
      connect: () => Promise<{
        runAndReadAll: (sql: string) => Promise<{
          columnNames: () => readonly string[];
          getRowObjects: () => readonly Readonly<Record<string, unknown>>[];
        }>;
        closeSync: () => void;
      }>;
      closeSync: () => void;
    }>;
  };
}

/**
 * Load the native DuckDB binding.
 *
 * This used to be a static import, which made the driver a hard requirement of every host that
 * merely imported the package — including hosts that only wanted SQLite, or Postgres, or a graph
 * store. `duckdb` is now an optional dependency, so a host without it is a supported host: the
 * refusal goes through the shared loader, which names the package to install.
 */
function loadDuckDb(): Promise<DuckDbModule> {
  return importOptionalDriver<DuckDbModule>('@duckdb/node-api', 'duckdb-native', 'the DuckDB binding is not installed');
}

/**
 * Native DuckDB adapter. This module is the reason the `-node` package exists:
 * it loads a native binding, so it must never be reachable from the browser
 * entry point (PLT1/PLT2). Loading is deferred to the first call, so the module itself is
 * importable without the binding.
 */
export async function createDuckDbEngine(options: DuckDbOptions = {}): Promise<Engine> {
  const { DuckDBInstance } = await loadDuckDb();
  const instance = await DuckDBInstance.create(
    options.path ?? ':memory:',
    options.readOnly ? { access_mode: 'READ_ONLY' } : undefined,
  );
  const connection = await instance.connect();
  let closed = false;

  return {
    id: 'duckdb-native',
    dialect: 'duckdb',
    streaming: false,
    async run(sql: string, runOptions?: { signal?: AbortSignal }): Promise<EngineResult> {
      if (closed) throw toNl2ChartsError('NL2C_E_ENGINE_UNAVAILABLE', 'engine is closed');
      if (runOptions?.signal?.aborted) {
        throw toNl2ChartsError('NL2C_E_TIMEOUT', 'query aborted before execution');
      }
      try {
        const reader = await connection.runAndReadAll(sql);
        return {
          columns: reader.columnNames(),
          rows: reader.getRowObjects().map(fromDuckDbRow),
        };
      } catch (error) {
        throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `duckdb query failed: ${readDriverError(error).message}`, error, {
          engine: 'duckdb-native',
          engineError: readDriverError(error),
        });
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      connection.closeSync();
      instance.closeSync();
    },
  };
}
