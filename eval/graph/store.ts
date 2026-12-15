/**
 * The store a measured column is read from, chosen once.
 *
 * Two columns (`psjs`, `executable`) re-read the statements a reading recorded and run them. Both
 * need the same decision: the leaderboard's engine (`NEO4J_PASSWORD`, the store the reading was
 * taken on) or the in-process one (`--kg`, for a machine without a Neo4j). Writing that decision
 * twice would be writing the tie-break between the two engines twice, and the difference between
 * them is a number this repository reports rather than hides.
 *
 * The identity expression is part of the store rather than of the metric because it is a property
 * of the engine: Neo4j spells a node's identity `elementId(n)`, Kuzu spells it `id(n)` and returns a
 * `{table, offset}` struct. A metric that hard-coded either would be a metric that only runs on one.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineRows, Runner } from './fidelity.js';
import { asRunResult } from './real.js';

/** How much of the embedded graph store's pages stay resident; the rest spill to the temp path. */
export const STORE_BUFFER_BYTES = 512 * 1024 * 1024;

export interface OpenedStore {
  readonly run: Runner;
  /** How this engine spells a node's identity, for the columns that compare node sets. */
  readonly idOf?: (variable: string) => string;
  readonly close: () => Promise<void>;
}

function argument(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

/**
 * Open the store named by `--kg` or by the environment.
 *
 * Returns `undefined` after saying why when the caller named neither: a column measured on a store
 * nobody chose would be a number about a fixture, and a stack trace would say that less clearly.
 */
export async function openStore(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<OpenedStore | undefined> {
  const kgPath = argument(argv, '--kg');
  if (kgPath === undefined) {
    const { createNeo4jClient } = await import('./neo4j.js');
    const password = env.NEO4J_PASSWORD;
    if (password === undefined || password === '') {
      log('NEO4J_PASSWORD is required, or pass --kg for the in-process engine');
      return undefined;
    }
    const transport = createNeo4jClient({
      url: env.NEO4J_URL ?? 'http://127.0.0.1:7474',
      user: env.NEO4J_USER ?? 'neo4j',
      password,
    });
    // The same mapping the runner uses at its port boundary, imported rather than re-spelled: a
    // second copy of it would be a second opinion about which column is which.
    return { run: async (statement: string) => asRunResult(await transport.run(statement)), close: async () => undefined };
  }
  const { readCypherFixture } = await import('./cypherbench.js');
  const { createCypherEngine, loadCypherDriver } = await import('@agentix-e/nl2charts-node/graph');
  // The largest released archive (`politics`, 694.8 MB) is past V8's string limit, so the store
  // reads it through the byte scanner rather than JSON.parse(readFileSync(...)), and builds the
  // fixture element by element so the parsed archive and the fixture never coexist. The fixture is
  // then out of scope before the engine's own store is materialized.
  //
  // The embedded store is opened on a temporary directory with a bounded buffer manager instead
  // of `:memory:`: the released `politics` graph holds 885k nodes and 1.5M relationships, and an
  // uncapped in-memory buffer plus the fixture exceeds this machine's container budget. The
  // temporary database is removed when the store closes.
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-kg-'));
  const databasePath = join(directory, 'store.lbug');
  const base = await loadCypherDriver('ladybug');
  const NativeDatabase = base.Database as unknown as new (path: string, bufferManagerSize?: number) => unknown;
  function CappedDatabase(this: unknown, _path: string): unknown {
    return new NativeDatabase(databasePath, STORE_BUFFER_BYTES);
  }
  const driver = { ...base, Database: CappedDatabase as unknown as typeof base.Database };
  let engine: Awaited<ReturnType<typeof createCypherEngine>>;
  try {
    const fixture = readCypherFixture(kgPath);
    engine = await createCypherEngine({ ...fixture, driver });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    run: (statement: string) => engine.run(statement) as Promise<EngineRows>,
    idOf: (variable: string) => `id(${variable})`,
    close: async () => {
      try {
        await engine.close();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}
