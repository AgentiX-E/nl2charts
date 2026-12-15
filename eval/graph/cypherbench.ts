/**
 * The released CypherBench corpus, read as data rather than as a fixture.
 *
 * `eval/graph/corpus.ts` holds twenty hand-written questions for the LDBC schema this repository
 * ships; it is a *board*, not a benchmark. CypherBench's released test set is the benchmark: 2,348
 * questions the authors wrote, each bound to one of seven property graphs, each shipping both the
 * human Cypher and the answer that Cypher produces on the released graph.
 *
 * Two invariants are enforced at parse time, because both are silent score corruptions rather than
 * load errors:
 *
 * 1. **A qid identifies one question.** A duplicate would be counted twice by any rate that does
 *    not deduplicate, and the two copies could carry different answers.
 * 2. **Every answer is row-shaped and every gold query is present.** A question with no gold, or
 *    with an answer that is not a list of rows, cannot be scored; scoring it would be scoring the
 *    scorer. This mirrors the rule the LDBC corpus states for itself.
 *
 * The graph assets are deliberately *not* parsed here. A `simplekg` archive is one JSON object with
 * `entities` and `relations`; turning it into the fixture shape the engine adapter takes is a
 * separate, testable step (`toCypherFixture`), so that the corpus can be read without 5 GB of graph.
 */
import type { CypherEngineOptions } from '@agentix-e/nl2charts-node/graph';
import { scanArchive } from './archive.js';

/** The seven graphs the released test set covers, as the corpus spells them. */
export const CYPHERBENCH_GRAPHS = [
  'movie',
  'politics',
  'fictional_character',
  'geography',
  'company',
  'nba',
  'flight_accident',
] as const;

export type CypherBenchGraph = (typeof CYPHERBENCH_GRAPHS)[number];

/** One released question: the human Cypher, and what it answers on the released graph. */
export interface CypherBenchCase {
  readonly qid: string;
  readonly graph: CypherBenchGraph;
  readonly question: string;
  /** The human query, unmodified — it is the definition of the answer, not a suggestion. */
  readonly gold: string;
  /** The released answer, as rows. Compared cell by cell by `ex.ts`. */
  readonly answer: readonly (readonly unknown[])[];
}

export interface CypherBenchCorpus {
  readonly cases: readonly CypherBenchCase[];
  /** Cases per graph, so a shard can be checked against the counts it claims. */
  readonly byGraph: ReadonlyMap<string, number>;
}

/** A refusal carries enough detail to tell "the engine cannot" from "the corpus is broken". */
export class CypherBenchParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CypherBenchParseError';
  }
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CypherBenchParseError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asGraph(value: unknown, path: string): CypherBenchGraph {
  if (typeof value !== 'string' || !(CYPHERBENCH_GRAPHS as readonly string[]).includes(value)) {
    throw new CypherBenchParseError(`${path}.graph is not one of the seven released graphs: ${String(value)}`);
  }
  return value as CypherBenchGraph;
}

function asAnswer(value: unknown, path: string): (readonly unknown[])[] {
  if (typeof value !== 'string') throw new CypherBenchParseError(`${path}.answer_json must be a JSON string`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new CypherBenchParseError(`${path}.answer_json is not JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new CypherBenchParseError(`${path}.answer_json must be a list of rows`);
  return parsed.map((row, index) => {
    if (!Array.isArray(row)) throw new CypherBenchParseError(`${path}.answer_json[${index}] is not a row`);
    return row as readonly unknown[];
  });
}

/**
 * Parse the released `test.json`.
 *
 * The file is a JSON array of objects with `qid`, `graph`, `nl_question`, `gold_cypher`,
 * `answer_json` (a JSON *string*) and a `from_template` provenance object. Only the four fields a
 * reading needs are kept; the provenance is dropped rather than carried, because a field nothing
 * reads is a field that drifts.
 */
export function parseCypherBench(text: string): CypherBenchCorpus {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CypherBenchParseError(`the corpus is not JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new CypherBenchParseError('the corpus must be a list of cases');
  const seen = new Set<string>();
  const byGraph = new Map<string, number>();
  const cases: CypherBenchCase[] = parsed.map((raw, index) => {
    const path = `case[${index}]`;
    const item = asRecord(raw, path);
    const qid = item.qid;
    if (typeof qid !== 'string' || qid === '') throw new CypherBenchParseError(`${path}.qid must be a non-empty string`);
    if (seen.has(qid)) throw new CypherBenchParseError(`${path}.qid is a duplicate: ${qid}`);
    seen.add(qid);
    const gold = item.gold_cypher;
    if (typeof gold !== 'string' || gold.trim() === '') {
      throw new CypherBenchParseError(`${path}.gold_cypher must be a non-empty string`);
    }
    const question = item.nl_question;
    if (typeof question !== 'string' || question.trim() === '') {
      throw new CypherBenchParseError(`${path}.nl_question must be a non-empty string`);
    }
    const graph = asGraph(item.graph, path);
    const answer = asAnswer(item.answer_json, path);
    byGraph.set(graph, (byGraph.get(graph) ?? 0) + 1);
    return { qid, graph, question, gold, answer };
  });
  return { cases, byGraph };
}

/** The cases of one shard, in corpus order. A graph the corpus does not carry is an empty shard. */
export function casesForGraph(corpus: CypherBenchCorpus, graph: string): readonly CypherBenchCase[] {
  return corpus.cases.filter((item) => item.graph === graph);
}

/** A `simplekg` archive: the graph a released question is answered on. */
export interface SimpleKg {
  readonly entities: readonly {
    readonly eid: string;
    readonly label: string;
    readonly name?: string;
    readonly description?: string | null;
    readonly aliases?: readonly string[];
    readonly properties?: Readonly<Record<string, unknown>>;
  }[];
  readonly relations: readonly {
    readonly rid: string;
    readonly label: string;
    readonly subj_id: string;
    readonly obj_id: string;
    readonly properties?: Readonly<Record<string, unknown>>;
  }[];
}

/**
 * Turn a `simplekg` archive into the fixture the Cypher adapter loads.
 *
 * Three fields of an entity are not "properties" in the archive but are columns a question reads:
 * `name`, `description` and `aliases`. They are hoisted, because a query says `m0.name` and a
 * fixture that left it nested would make every such query a type error rather than a miss.
 *
 * The archive's `eid` becomes the adapter key and is *also* kept as the `id` column: the released
 * gold queries never project it, but a reading that cannot name a node cannot explain a difference.
 */
function nodeOf(entity: SimpleKg['entities'][number]): CypherEngineOptions['nodes'][number] {
  return {
    id: entity.eid,
    labels: [entity.label],
    props: {
      id: entity.eid,
      name: entity.name ?? null,
      description: entity.description ?? null,
      aliases: [...(entity.aliases ?? [])],
      ...(entity.properties ?? {}),
    },
  };
}

function edgeOf(relation: SimpleKg['relations'][number]): CypherEngineOptions['edges'][number] {
  return {
    from: relation.subj_id,
    to: relation.obj_id,
    type: relation.label,
    props: { rid: relation.rid, ...(relation.properties ?? {}) },
  };
}

export function toCypherFixture(kg: SimpleKg): CypherEngineOptions {
  return { nodes: kg.entities.map(nodeOf), edges: kg.relations.map(edgeOf) };
}

/**
 * Build the fixture directly from a released archive, one element at a time.
 *
 * The archive is parsed element by element and each one becomes a fixture node or edge
 * immediately, so the intermediate `SimpleKg` object graph is never built. On `politics` the
 * saved copy is what keeps the in-process measurement inside the container's memory budget.
 */
export function readCypherFixture(path: string): CypherEngineOptions {
  const nodes: CypherEngineOptions['nodes'][number][] = [];
  const edges: CypherEngineOptions['edges'][number][] = [];
  scanArchive(path, {
    entity: (entity) => {
      nodes.push(nodeOf(entity));
    },
    relation: (relation) => {
      edges.push(edgeOf(relation));
    },
  });
  return { nodes, edges };
}
