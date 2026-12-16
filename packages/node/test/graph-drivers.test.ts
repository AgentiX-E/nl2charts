import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { createCypherEngine, cypherSchemaOf, loadCypherDriver, CYPHER_DRIVERS } from '../src/graph-engines.js';
import type { CypherDriver } from '../src/graph-engines.js';

describe('loadCypherDriver — the shipped driver is the maintained fork, and an absence is named', () => {
  it('loads LadybugDB by default and reports itself under that name', async () => {
    const driver = await loadCypherDriver();
    expect(driver.id).toBe('ladybug');
    expect(typeof driver.Database).toBe('function');
    expect(typeof driver.Connection).toBe('function');
  });

  it('names the package to install when the driver is not there', async () => {
    // Kùzu is no longer a dependency: it was archived in October 2025 after the acquisition, and
    // shipping an unmaintained native engine is a security decision rather than a neutral one.
    // Asking for it by name has to fail with a sentence a host can act on, not a module-not-found
    // from three frames down.
    expect.assertions(3);
    try {
      await loadCypherDriver('kuzu');
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_UNAVAILABLE');
      expect((error as { message: string }).message).toContain('add kuzu as a dependency');
    }
  });

  it('lists the two names it can load', () => {
    expect([...CYPHER_DRIVERS]).toEqual(['ladybug', 'kuzu']);
  });
});

/**
 * A driver that is not a database.
 *
 * This is the whole point of the `CypherDriver` seam: the adapter's contract is two constructors
 * and five methods, so an engine can be faked in a test — and, more importantly, a real engine
 * nobody wrote an adapter for can be injected in production. The fake records what it was asked to
 * execute, which is how the guarantees below are checked without a database.
 */
interface Recording {
  readonly driver: CypherDriver;
  readonly statements: string[];
  readonly closed: string[];
}

interface RecordingOptions {
  readonly rows?: (statement: string) => Record<string, unknown>[];
  /** Throw while reading a result set, the half of a failure that leaves a native handle open. */
  readonly readFails?: boolean;
  /** Throw while executing, before any result set exists. */
  readonly execFails?: (statement: string) => boolean;
  /** Expose the prepared-statement pair the bulk loader probes for. */
  readonly bulk?: boolean;
}

function recordingDriver(options: RecordingOptions = {}): Recording {
  const answer = options.rows ?? ((): Record<string, unknown>[] => [{ n: 1 }]);
  const statements: string[] = [];
  const closed: string[] = [];
  const driver = {
    id: 'recording',
    Database: class {
      close = async (): Promise<void> => {
        closed.push('database');
      };
    },
    Connection: class {
      query = async (statement: string): Promise<unknown> => {
        statements.push(statement);
        if (options.execFails?.(statement) === true) throw new Error('binder exception');
        const rows = answer(statement);
        return {
          getAll: async (): Promise<Record<string, unknown>[]> => {
            if (options.readFails === true) throw new Error('read failed');
            return rows;
          },
          close: (): void => {
            closed.push('result');
          },
        };
      };
      close = async (): Promise<void> => {
        closed.push('connection');
      };
      prepare = options.bulk === true
        ? async (statement: string): Promise<unknown> => {
            statements.push(statement);
            return { statement };
          }
        : undefined;
      execute = options.bulk === true
        ? async (prepared: unknown, params?: Record<string, unknown>): Promise<unknown> => {
            const rows = (params?.rows ?? []) as unknown[];
            statements.push(`execute ${String((prepared as { statement: string }).statement)} rows=${String(rows.length)}`);
            return {
              getAll: async (): Promise<Record<string, unknown>[]> => [],
              close: (): void => {
                closed.push('result');
              },
            };
          }
        : undefined;
    },
  };
  return { driver: driver as unknown as CypherDriver, statements, closed };
}

const ONE_CITY = [{ id: 'n1', labels: ['City'], props: { name: 'Beijing' } }] as const;

describe('createCypherEngine — the adapter names no product, so any binding fits', () => {
  it('loads the fixture into an injected driver and answers a read from it', async () => {
    const { driver, statements } = recordingDriver();
    const engine = await createCypherEngine({ driver, nodes: ONE_CITY, edges: [] });
    expect(engine.id).toBe('cypher-recording');
    const result = await engine.run('MATCH (n) RETURN count(*) AS n');
    expect(result.rows).toEqual([{ n: 1 }]);
    // The fixture is created through the driver, not through a second implementation of DDL.
    expect(statements.some((statement) => statement.startsWith('CREATE NODE TABLE'))).toBe(true);
    await engine.close();
  });

  it('reports the shipped driver as cypher-ladybug', async () => {
    const engine = await createCypherEngine({ nodes: [...ONE_CITY], edges: [] });
    expect(engine.id).toBe('cypher-ladybug');
    expect(engine.dialect).toBe('cypher');
    await engine.close();
  });

  it('keeps the read-only gate in front of the driver', async () => {
    const { driver, statements } = recordingDriver();
    const engine = await createCypherEngine({ driver, nodes: ONE_CITY, edges: [] });
    const before = statements.length;
    await expect(engine.run('CREATE (:City)')).rejects.toMatchObject({ code: 'NL2C_E_GUARD_REJECTED' });
    expect(statements).toHaveLength(before);
    await engine.close();
  });

  it('refuses a multi-label pattern, which both embedded engines answer as a union', async () => {
    const { driver } = recordingDriver();
    const engine = await createCypherEngine({ driver, nodes: ONE_CITY, edges: [] });
    await expect(engine.run('MATCH (c:City:Country) RETURN c')).rejects.toMatchObject({ code: 'NL2C_E_NOT_SUPPORTED' });
    await engine.close();
  });

  it('closes every result set, including one read that threw', async () => {
    const { driver, closed } = recordingDriver({ readFails: true });
    const engine = await createCypherEngine({ driver, nodes: ONE_CITY, edges: [] });
    await expect(engine.run('MATCH (n) RETURN n')).rejects.toMatchObject({ code: 'NL2C_E_ENGINE_FAILED' });
    expect(closed).toContain('result');
    await engine.close();
    expect(closed).toContain('database');
  });

  it('refuses a fixture whose property collides with the adapter key, before the driver sees it', async () => {
    const { driver, statements } = recordingDriver();
    await expect(
      createCypherEngine({ driver, nodes: [{ id: 'n1', labels: ['City'], props: { __KEY: 'x' } }], edges: [] }),
    ).rejects.toMatchObject({ code: 'NL2C_E_INVALID_INPUT' });
    expect(statements).toHaveLength(0);
  });

  it('closes both handles when the driver refuses the fixture it was given', async () => {
    const { driver, closed } = recordingDriver({ execFails: (statement) => statement.startsWith('CREATE NODE TABLE') });
    await expect(createCypherEngine({ driver, nodes: ONE_CITY, edges: [] })).rejects.toMatchObject({
      code: 'NL2C_E_INVALID_INPUT',
    });
    // A half-loaded fixture that keeps a native handle open is a leak the next engine inherits.
    expect(closed).toEqual(['connection', 'database']);
  });

  it('refuses a statement after close rather than reaching into a freed handle', async () => {
    const { driver } = recordingDriver();
    const engine = await createCypherEngine({ driver, nodes: ONE_CITY, edges: [] });
    await engine.close();
    await expect(engine.run('MATCH (n) RETURN n')).rejects.toMatchObject({ code: 'NL2C_E_ENGINE_UNAVAILABLE' });
    // Closing twice is what a caller with a `finally` does.
    await engine.close();
  });
});

describe('the bulk loader falls back when a fixture cannot bind as parameters', () => {
  it('loads scalar fixtures through prepared UNWIND batches when the connection exposes them', async () => {
    const { driver, statements } = recordingDriver({ bulk: true });
    const engine = await createCypherEngine({ driver, nodes: ONE_CITY, edges: [] });
    expect(statements.some((statement) => statement.startsWith('UNWIND $rows AS row'))).toBe(true);
    expect(statements.some((statement) => statement.startsWith('execute UNWIND $rows AS row'))).toBe(true);
    expect(statements.some((statement) => statement.startsWith('CREATE (n1:`City`'))).toBe(false);
    await engine.close();
  });

  it('falls back to per-pattern CREATE when a node property is an object a parameter cannot carry', async () => {
    const { driver, statements } = recordingDriver({ bulk: true });
    const engine = await createCypherEngine({
      driver,
      nodes: [{ id: 'n1', labels: ['City'], props: { name: 'Beijing', meta: { source: 'census' } } }],
      edges: [],
    });
    expect(statements.some((statement) => statement.startsWith('CREATE (n1:`City`'))).toBe(true);
    expect(statements.some((statement) => statement.startsWith('UNWIND $rows AS row'))).toBe(false);
    await engine.close();
  });
});

describe('the schema is published, not guessed', () => {
  it('names labels, relationship types and the property of each label', () => {
    const schema = cypherSchemaOf({
      nodes: [
        { id: 'n1', labels: ['Person'], props: { pid: 1, name: 'Ada' } },
        { id: 'n2', labels: ['City'], props: { name: 'Beijing' } },
      ],
      edges: [{ from: 'n1', to: 'n2', type: 'LIVES_IN', props: {} }],
      identifierProperty: 'pid',
    });
    expect([...schema.labels].sort()).toEqual(['City', 'Person']);
    expect(schema.relationshipTypes).toEqual(['LIVES_IN']);
    const name = schema.properties.find((property) => property.name === 'name');
    expect([...(name?.labels ?? [])].sort()).toEqual(['City', 'Person']);
  });
});
