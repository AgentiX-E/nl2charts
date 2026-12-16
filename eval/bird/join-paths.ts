/**
 * The join-path hint: the shortest foreign-key path between the tables a question names.
 *
 * SchemaGraphSQL (EACL 2026 Findings) shows an explicit ordered join path in the prompt before
 * generation, derived by walking the schema's foreign-key graph from the entities the question
 * names. This repository already owns the graph (`eval/bird/join-graph.ts`) and has priced its
 * closure for pruning and for retrieval, but no arm had ever put a path itself in front of the
 * model. The rule lives here rather than in `run.ts` so the block the run sends and the block a
 * test pins are the same function.
 *
 * The block is deterministic: seeds are the card's own order, a tie between two equal-length paths
 * is broken by card order, and a path through a table the card does not show is not rendered.
 * Without those three rules the block would change bytes between two runs over one artifact and a
 * paired delta would read as the model's noise.
 */
import type { Recaller, SchemaTable } from '@agentix-e/nl2charts-ai';
import type { JoinGraph } from './join-graph.js';
import { CANDIDATE_RECALLERS, linkedTables } from './prune.js';

/** The sentence that names what the lines below are, rendered under `【Join paths】`. */
export const JOIN_PATH_HEADING = 'Shortest join paths over the foreign keys between the tables the question names:';

/** The lines one question's hint carries, and how many seeds it could not connect. */
export interface JoinPathLines {
  /** One line per path added to the tree, each `a -> b -> c` in card spelling. */
  readonly lines: readonly string[];
  /** Seeds left unconnected because no path stayed inside the card, or none existed at all. */
  readonly omitted: number;
}

/** The rendered hint, the seeds it started from and the outcome of the walk. */
export interface JoinPathHint extends JoinPathLines {
  /** Seeds in card spelling and card order; empty when the question names no table. */
  readonly seeds: readonly string[];
  /** Heading plus lines, or empty when no path was found. */
  readonly text: string;
}

/** A question whose tables and graph decide which paths the hint can render. */
export interface JoinPathInput {
  readonly schema: readonly SchemaTable[];
  readonly question: string;
  readonly graph: JoinGraph;
  /** The recaller set that turns the question into seeds; the candidate set adds `table`. */
  readonly recallers?: readonly Recaller[];
}

/**
 * Walk from the first seed to each remaining seed and write the path that connects it.
 *
 * The seeds are visited in card order and every node already connected acts as a source at
 * distance zero, so the tree takes the shortest path from the connected part rather than the
 * shortest path from the first seed — `orders -> customers` followed by `customers -> regions`,
 * not a repeat of the prefix. A seed already reached as an intermediate table adds no line.
 */
export function joinPathsOf(
  schema: readonly SchemaTable[],
  seeds: readonly string[],
  graph: JoinGraph,
): JoinPathLines {
  const order = new Map(schema.map((table, index) => [table.table.toLowerCase(), index]));
  const spelling = new Map(schema.map((table) => [table.table.toLowerCase(), table.table]));
  const unique = [...new Set(seeds.map((seed) => seed.toLowerCase()))].filter((seed) => order.has(seed));
  if (unique.length < 2) return { lines: [], omitted: 0 };
  for (const seed of unique) {
    if (graph.adjacency.get(seed) === undefined) {
      throw new Error(`join paths: table '${seed}' has no adjacency in the graph (not in the graph)`);
    }
  }
  const connected = new Set<string>([unique[0] as string]);
  const lines: string[] = [];
  for (const target of unique.slice(1)) {
    if (connected.has(target)) continue;
    const parent = new Map<string, string>();
    const queue = [...connected];
    const seen = new Set<string>(connected);
    let found = false;
    while (queue.length > 0 && !found) {
      const current = queue.shift() as string;
      // Neighbours off the card are dropped before the walk: a path through a table the prompt
      // does not show would name an identifier the model cannot read, and dropping them here is
      // the same rule as the later check without making the sort depend on absent tables.
      const neighbours = [...(graph.adjacency.get(current) ?? [])]
        .filter((name) => order.has(name))
        .sort((left, right) => (order.get(left) as number) - (order.get(right) as number));
      for (const neighbour of neighbours) {
        if (seen.has(neighbour)) continue;
        seen.add(neighbour);
        parent.set(neighbour, current);
        if (neighbour === target) {
          found = true;
          break;
        }
        queue.push(neighbour);
      }
    }
    if (!found) continue;
    const path: string[] = [target];
    let cursor = target;
    while (parent.has(cursor)) {
      cursor = parent.get(cursor) as string;
      path.push(cursor);
    }
    path.reverse();
    // A path through a table the card does not show would name an identifier the model cannot
    // read; the seed stays unconnected and is counted in `omitted`.
    if (path.some((name) => !spelling.has(name))) continue;
    lines.push(path.map((name) => spelling.get(name) as string).join(' -> '));
    for (const name of path) connected.add(name);
  }
  const omitted = unique.filter((seed) => !connected.has(seed)).length;
  return { lines, omitted };
}

/** Derive the seeds from the question, then render the block. */
export function joinPathHint(input: JoinPathInput): JoinPathHint {
  const linked = linkedTables(input.question, input.schema, input.recallers ?? CANDIDATE_RECALLERS);
  const seeds = input.schema
    .filter((table) => linked.has(table.table.toLowerCase()))
    .map((table) => table.table);
  const outcome = joinPathsOf(input.schema, seeds, input.graph);
  const text = outcome.lines.length === 0 ? '' : [JOIN_PATH_HEADING, ...outcome.lines].join('\n');
  return { seeds, ...outcome, text };
}
