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
import { readFileSync } from 'node:fs';
import type { EngineRows, Runner } from './fidelity.js';
import { asRunResult } from './real.js';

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
  const { toCypherFixture } = await import('./cypherbench.js');
  const { createCypherEngine } = await import('@agentix-e/nl2charts-node/graph');
  const archive = JSON.parse(readFileSync(kgPath, 'utf8')) as Parameters<typeof toCypherFixture>[0];
  const engine = await createCypherEngine(toCypherFixture(archive));
  return {
    run: (statement: string) => engine.run(statement) as Promise<EngineRows>,
    idOf: (variable: string) => `id(${variable})`,
    close: () => engine.close(),
  };
}
