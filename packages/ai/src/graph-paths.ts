/**
 * Directed two-hop relationship paths derived from a graph schema.
 *
 * A schema's endpoints are printed as separate `FROM`/`TO` pairs, and a model that must join two
 * relationships has to compose those pairs itself. The path block writes the composition out: each
 * directed two-hop path is a chain `(:A)-[:R]->(:B)-[:S]->(:C)` whose first edge ends where its second
 * begins. The block is derived only from the schema (never from a question or a gold query), so it
 * is a fact about the store the prompt may state.
 *
 * The cap is short on purpose: a wide schema can compose dozens of paths, and a prompt block that
 * grows with the schema is a tax on every question. Six paths is the registered block from the
 * round-386 CypherBench reading; schemas with fewer paths print every one of them.
 */
import type { GraphSchema } from '@agentix-e/nl2charts-spec';

/** The heading the block carries, kept beside the block so both are one declaration. */
export const PATH_BLOCK_HEADING = 'Two-hop relationship paths over the graph schema (each step follows a relationship to its target label):';

/** The most paths a prompt block may list, so a wide schema cannot double the prompt. */
export const PATH_CAP = 6;

/** One directed two-hop path through a graph schema's relationship endpoints. */
export interface TwoHopPath {
  readonly from: string;
  readonly first: string;
  readonly mid: string;
  readonly second: string;
  readonly to: string;
  readonly key: string;
}

/** The schema's directed two-hop paths, in `relationshipEnds` order. */
export function twoHopPaths(schema: GraphSchema, maxPaths: number = Infinity): readonly TwoHopPath[] {
  const ends = schema.relationshipEnds ?? [];
  const seen = new Set<string>();
  const paths: TwoHopPath[] = [];
  for (const first of ends) {
    for (const second of ends) {
      if (first.to !== second.from) continue;
      const key = `${first.from}|${first.type}|${first.to}|${second.type}|${second.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      paths.push({
        from: first.from,
        first: first.type,
        mid: first.to,
        second: second.type,
        to: second.to,
        key,
      });
      if (paths.length >= maxPaths) return paths;
    }
  }
  return paths;
}

/** One path as the prompt prints it. */
export function pathText(path: TwoHopPath): string {
  return `(:${path.from})-[:${path.first}]->(:${path.mid})-[:${path.second}]->(:${path.to})`;
}

/** The block appended after the schema, or the empty string when there is no two-hop path. */
export function renderPathBlock(schema: GraphSchema, maxPaths: number = PATH_CAP): string {
  const paths = twoHopPaths(schema, maxPaths);
  if (paths.length === 0) return '';
  return [PATH_BLOCK_HEADING, ...paths.map((path) => `  ${pathText(path)}`)].join('\n');
}
