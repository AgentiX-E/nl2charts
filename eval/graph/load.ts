/**
 * A `simplekg` archive, written into a Neo4j as statements.
 *
 * The released graphs are one JSON object each (`entities`, `relations`), and the released
 * deployment loads them with a published container that mounts the file. This module does the same
 * load over the same HTTP interface the answers are measured through, for two reasons: the one
 * instrument then has one transport, and a self-hosted reader can point it at any Neo4j rather
 * than at a specific image tag.
 *
 * Three decisions are worth stating because each is silent when wrong:
 *
 * 1. **A label cannot be a parameter**, so it is interpolated — through the same quoter the Cypher
 *    adapter uses, which refuses an empty name or a backtick rather than emitting one.
 * 2. **A uniqueness constraint per label is what makes the id an identity.** Without it, loading the
 *    same archive twice doubles the graph and every count in the corpus becomes wrong, which no exit
 *    code would show.
 * 3. **An edge whose endpoint is absent is dropped and counted.** `MATCH` on a missing node creates
 *    nothing and returns no error, so a dangling endpoint would load "successfully" with fewer
 *    edges than the archive has; the count is reported so the loader can refuse to claim success.
 */
import { quoteCypherIdentifier } from '@agentix-e/nl2charts-spec';
import type { SimpleKg } from './cypherbench.js';
import { readArchive } from './archive.js';
import { runIfEntry } from './entry.js';

/** One statement and the rows it applies. `rows` is a parameter, never interpolated. */
export interface LoadStatement {
  readonly statement: string;
  readonly params: { readonly rows: readonly unknown[] };
  /** Which label or relationship type this batch writes — for progress and for the ledger. */
  readonly label: string;
}

export interface LoadPlan {
  readonly constraints: readonly string[];
  readonly nodes: readonly LoadStatement[];
  readonly edges: readonly LoadStatement[];
  readonly skipped: { readonly edges: number; readonly nodes: number };
}

/** Rows per transaction. Large enough to amortise HTTP, small enough to finish in seconds. */
export const LOAD_BATCH = 5_000;

function batches<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < rows.length; index += size) out.push(rows.slice(index, index + size));
  return out;
}

/**
 * Plan the load of one archive.
 *
 * Pure: it writes statements and nothing else, so the whole of a 700 MB graph's load can be checked
 * without a server — which is the only way the batching and the endpoint check can have tests.
 */
export function planLoad(kg: SimpleKg, batch: number = LOAD_BATCH): LoadPlan {
  if (batch < 1) throw new Error('batch must be at least one row');

  const labelOf = new Map<string, string>();
  const byLabel = new Map<string, Record<string, unknown>[]>();
  for (const entity of kg.entities) {
    if (typeof entity.eid !== 'string' || entity.eid === '') {
      throw new Error(`an entity has no eid, so nothing can point at it: ${JSON.stringify(entity).slice(0, 120)}`);
    }
    if (typeof entity.label !== 'string' || entity.label === '') {
      throw new Error(`entity ${entity.eid} has no label`);
    }
    if (labelOf.has(entity.eid)) {
      throw new Error(`entity ${entity.eid} appears twice; the uniqueness constraint would fail at load time`);
    }
    labelOf.set(entity.eid, entity.label);
    const rows = byLabel.get(entity.label) ?? [];
    rows.push({
      id: entity.eid,
      name: entity.name ?? null,
      description: entity.description ?? null,
      aliases: [...(entity.aliases ?? [])],
      ...(entity.properties ?? {}),
    });
    byLabel.set(entity.label, rows);
  }

  const nodes: LoadStatement[] = [];
  for (const [label, rows] of byLabel) {
    for (const slice of batches(rows, batch)) {
      nodes.push({
        statement: `UNWIND $rows AS row CREATE (n:${quoteCypherIdentifier(label)}) SET n = row`,
        params: { rows: slice },
        label,
      });
    }
  }

  // An edge is identified by its type *and* the label pair it runs between: the same type can join
  // two different pairs, and a `MATCH` that assumed one pair would create nothing for the other.
  const byTrip = new Map<string, { type: string; from: string; to: string; rows: Record<string, unknown>[] }>();
  let skippedEdges = 0;
  for (const relation of kg.relations) {
    const from = labelOf.get(relation.subj_id);
    const to = labelOf.get(relation.obj_id);
    if (from === undefined || to === undefined) {
      skippedEdges += 1;
      continue;
    }
    const key = `${relation.label}\u0000${from}\u0000${to}`;
    const entry = byTrip.get(key) ?? { type: relation.label, from, to, rows: [] };
    entry.rows.push({ from: relation.subj_id, to: relation.obj_id, props: { rid: relation.rid, ...(relation.properties ?? {}) } });
    byTrip.set(key, entry);
  }

  const edges: LoadStatement[] = [];
  for (const entry of byTrip.values()) {
    for (const slice of batches(entry.rows, batch)) {
      edges.push({
        statement: `UNWIND $rows AS row MATCH (a:${quoteCypherIdentifier(entry.from)} {id: row.from}), `
          + `(b:${quoteCypherIdentifier(entry.to)} {id: row.to}) `
          + `CREATE (a)-[r:${quoteCypherIdentifier(entry.type)}]->(b) SET r = row.props`,
        params: { rows: slice },
        label: entry.type,
      });
    }
  }

  const constraints = [...byLabel.keys()].map(
    (label) => `CREATE CONSTRAINT IF NOT EXISTS FOR (n:${quoteCypherIdentifier(label)}) REQUIRE n.id IS UNIQUE`,
  );

  // Nodes are never dropped: an entity with no id or no label is a refusal above, not a skip.
  return { constraints, nodes, edges, skipped: { edges: skippedEdges, nodes: 0 } };
}

/** What the loader needs from a store: statements in, rows out. */
export interface LoadTransport {
  run(statement: string, params?: Readonly<Record<string, unknown>>): Promise<unknown>;
}

export interface LoadReceipt {
  readonly constraints: number;
  readonly nodes: number;
  readonly edges: number;
  readonly batches: number;
}

/**
 * Apply a plan.
 *
 * Sequential on purpose: a constraint must exist before the nodes it constrains, and the nodes
 * before the edges that `MATCH` them. Batching is already inside the plan, so there is nothing to
 * gain from concurrency and one ordering bug to lose.
 */
export async function applyPlan(
  transport: LoadTransport,
  plan: LoadPlan,
  log: (line: string) => void = () => undefined,
): Promise<LoadReceipt> {
  for (const statement of plan.constraints) await transport.run(statement);
  let nodes = 0;
  for (const batch of plan.nodes) {
    await transport.run(batch.statement, batch.params);
    nodes += batch.params.rows.length;
    log(`loaded ${nodes} nodes`);
  }
  let edges = 0;
  for (const batch of plan.edges) {
    await transport.run(batch.statement, batch.params);
    edges += batch.params.rows.length;
    log(`loaded ${edges} edges`);
  }
  return {
    constraints: plan.constraints.length,
    nodes,
    edges,
    batches: plan.nodes.length + plan.edges.length + plan.constraints.length,
  };
}

export interface LoadDeps {
  readonly transport?: LoadTransport;
  readonly log?: (line: string) => void;
}

/**
 * The CLI.
 *
 * A dangling endpoint is a refusal rather than a warning: `MATCH` on a node that was never loaded
 * silently creates nothing, so an archive whose edges point outside it would load "successfully"
 * with a smaller graph and every count in the corpus would be wrong by an amount nobody would see.
 */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, deps: LoadDeps = {}): Promise<number> {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const kgPath = value('--kg');
  if (kgPath === undefined) throw new Error('--kg is required');
  // Read as bytes, element by element. `JSON.parse(readFileSync(path, 'utf8'))` cannot return the
  // largest released graph at all: `politics` is 694.8 MB and V8 refuses a string past 2^29 - 24
  // characters, so the loader died after the fetch and after the store was up.
  const kg = readArchive(kgPath);
  const plan = planLoad(kg, Number(value('--batch') ?? LOAD_BATCH));
  if (plan.skipped.edges > 0) {
    throw new Error(`${plan.skipped.edges} edge(s) point at an entity the archive does not have`);
  }
  let transport = deps.transport;
  if (transport === undefined) {
    const { createNeo4jClient } = await import('./neo4j.js');
    const password = env.NEO4J_PASSWORD;
    if (password === undefined || password === '') throw new Error('NEO4J_PASSWORD is required');
    transport = createNeo4jClient({
      url: env.NEO4J_URL ?? 'http://127.0.0.1:7474',
      user: env.NEO4J_USER ?? 'neo4j',
      password,
    });
  }
  const log = deps.log ?? ((line: string) => console.log(line));
  const receipt = await applyPlan(transport, plan, log);
  log(`${receipt.nodes} nodes, ${receipt.edges} edges, ${receipt.constraints} constraints in ${receipt.batches} batches`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
