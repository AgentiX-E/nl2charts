/**
 * The zero-call case for the next Text2Cypher prompt mechanism.
 *
 * The only closed Cypher lever is the engine-error rewrite; the prompt-shaped route has never been
 * priced. A source re-read named a schema-constrained property hint and a two-hop relationship
 * path block. The first is already shipped: `schemaDdl` writes every label's own columns and every
 * relationship's endpoints, so a "schema property hint" would repeat what the model already reads.
 * The second is missing: the schema names each relationship's endpoints, but a question that walks
 * two relationships has to assemble the chain from two statements.
 *
 * This tool measures the corpus and the cached schemas without a model call:
 *
 * - It reads the released CypherBench test corpus through the same parser the board uses, so a
 *   malformed case fails here rather than in a paid dispatch.
 * - It counts the relationship references in every human Cypher query (the corpus has at most two
 *   per question) and how many questions are therefore multi-hop.
 * - Where a schema file is present, it derives the directed two-hop relationship paths from
 *   `relationshipEnds`, renders the block, measures its characters beside `schemaDdl`, and counts
 *   how many questions contain both relationship types of a schema path.
 *
 * The path block is built from the schema alone; the gold query is read only to measure coverage.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { schemaDdl } from '@agentix-e/nl2charts-ai/graph';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { runIfEntry } from './entry.js';
import { parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase } from './cypherbench.js';
import { graphSchemaOfBench } from './schema.js';
import type { BenchSchema } from './schema.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** The heading the two-hop relationship block would add after the graph schema. */
export const PATH_BLOCK_HEADING = 'Two-hop relationship paths over the graph schema (each step follows a relationship to its target label):';

/** The most paths a prompt block may list, so a wide schema cannot double the prompt. */
export const PATH_CAP = 6;

/** The default corpus and schema cache the workflow downloads. */
export const DEFAULT_CORPUS = resolve(ROOT, 'eval/.cache/cypherbench/test.json');
export const DEFAULT_SCHEMA_DIR = resolve(ROOT, 'eval/.cache/cypherbench');

/** Every relationship reference in a human Cypher query, in query order. */
export function relationshipRefs(query: string): readonly string[] {
  const refs: string[] = [];
  const pattern = /(?:<-|-)\s*\[\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*)?:\s*([A-Za-z_][A-Za-z0-9_]*)/gu;
  for (const match of query.matchAll(pattern)) {
    if (match[1] !== undefined) refs.push(match[1]);
  }
  return refs;
}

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

/** One path as the prompt would print it. */
export function pathText(path: TwoHopPath): string {
  return `(:${path.from})-[:${path.first}]->(:${path.mid})-[:${path.second}]->(:${path.to})`;
}

/** The block appended after the schema, or the empty string when there is no two-hop path. */
export function renderPathBlock(schema: GraphSchema, maxPaths: number = PATH_CAP): string {
  const paths = twoHopPaths(schema, maxPaths);
  if (paths.length === 0) return '';
  return [PATH_BLOCK_HEADING, ...paths.map((path) => `  ${pathText(path)}`)].join('\n');
}

/**
 * Whether a query's relationship refs contain both types of a schema path.
 *
 * Two occurrences are required, so a path whose two steps share a type only matches a question
 * that actually walks that relationship twice.
 */
export function coveredByTypes(
  refs: readonly string[],
  paths: readonly TwoHopPath[],
): boolean {
  if (refs.length < 2) return false;
  for (const path of paths) {
    for (let left = 0; left < refs.length; left += 1) {
      if (refs[left] !== path.first) continue;
      for (let right = 0; right < refs.length; right += 1) {
        if (right !== left && refs[right] === path.second) return true;
      }
    }
  }
  return false;
}

/** Whether every declared endpoint pair is already printed by `schemaDdl`. */
export function auditEndpoints(schema: GraphSchema): {
  readonly endpoints: number;
  readonly inDdl: number;
  readonly alreadyRendered: boolean;
} {
  const ddl = schemaDdl(schema, 'cypher');
  const endpoints = schema.relationshipEnds ?? [];
  let inDdl = 0;
  for (const end of endpoints) {
    const escaped = end.type.replace(/`/gu, '``');
    const token = `CREATE REL TABLE \`${escaped}\``;
    const line = ddl.split('\n').find((entry) => entry.startsWith(token));
    if (
      line !== undefined
      && line.includes(`FROM \`${end.from}\``)
      && line.includes(`TO \`${end.to}\``)
    ) {
      inDdl += 1;
    }
  }
  return { endpoints: endpoints.length, inDdl, alreadyRendered: inDdl === endpoints.length };
}

/** The report, printed and written as JSON. */
export interface PathGapReport {
  readonly questions: number;
  readonly graphs: Readonly<Record<string, number>>;
  readonly hops: Readonly<Record<'0' | '1' | '2' | '3+', number>>;
  readonly multiHop: {
    readonly questions: number;
    readonly sharePct: number;
    readonly byGraph: Readonly<Record<string, number>>;
  };
  readonly distinctRelationTypes: number;
  readonly schemas: {
    readonly heading: string;
    readonly graphs: number;
    readonly graphsWithPaths: number;
    readonly totalPaths: number;
    readonly cappedTotalPaths: number;
    readonly maxGraphChars: number;
    readonly meanCharsPerQuestion: number;
    readonly maxDdlRatio: number;
    readonly schemaQuestions: number;
    readonly cap: number;
    readonly cappedMaxGraphChars: number;
    readonly cappedMeanCharsPerQuestion: number;
    readonly cappedMaxDdlRatio: number;
    readonly coveredQuestions: number;
    readonly coveredMultiHopQuestions: number;
    readonly endpoints: number;
    readonly endpointsInDdl: number;
    readonly alreadyRendered: boolean;
  };
}

/** Build the report from parsed cases and whichever graph schemas are available. */
export function analysisOf(input: {
  readonly cases: readonly CypherBenchCase[];
  readonly schemas: ReadonlyMap<string, GraphSchema>;
}): PathGapReport {
  const graphs: Record<string, number> = {};
  const hops: Record<'0' | '1' | '2' | '3+', number> = { '0': 0, '1': 0, '2': 0, '3+': 0 };
  const multiByGraph: Record<string, number> = {};
  const refTypes = new Set<string>();
  const cache = new Map<string, { readonly paths: readonly TwoHopPath[]; readonly chars: number; readonly cappedChars: number; readonly ddlChars: number }>();
  let multiQuestions = 0;
  let coveredQuestions = 0;
  let coveredMulti = 0;
  let charsTotal = 0;
  let maxGraphChars = 0;
  let maxDdlRatio = 0;
  let cappedMaxGraphChars = 0;
  let cappedMaxDdlRatio = 0;
  let cappedCharsTotal = 0;
  let schemaQuestions = 0;
  let totalPaths = 0;
  let cappedTotalPaths = 0;
  let graphsWithPaths = 0;
  let endpoints = 0;
  let endpointsInDdl = 0;
  let alreadyRendered = true;

  for (const one of input.cases) {
    graphs[one.graph] = (graphs[one.graph] ?? 0) + 1;
    const refs = relationshipRefs(one.gold);
    for (const type of refs) refTypes.add(type);
    const bucket: '0' | '1' | '2' | '3+' = refs.length >= 3 ? '3+' : (String(refs.length) as '0' | '1' | '2');
    hops[bucket] += 1;
    const multi = refs.length >= 2;
    if (multi) {
      multiQuestions += 1;
      multiByGraph[one.graph] = (multiByGraph[one.graph] ?? 0) + 1;
    }
    let audit = cache.get(one.graph);
    if (audit === undefined) {
      const schema = input.schemas.get(one.graph);
      if (schema === undefined) continue;
      const paths = twoHopPaths(schema);
      const chars = renderPathBlock(schema, Infinity).length;
      const cappedChars = renderPathBlock(schema).length;
      const ddlChars = schemaDdl(schema, 'cypher').length;
      audit = { paths: twoHopPaths(schema, PATH_CAP), chars, cappedChars, ddlChars };
      cache.set(one.graph, audit);
      totalPaths += paths.length;
      cappedTotalPaths += paths.length > PATH_CAP ? PATH_CAP : paths.length;
      if (paths.length > 0) graphsWithPaths += 1;
      const ratio = (rendered: number): number => rendered / Math.max(ddlChars, 1);
      if (chars > maxGraphChars) maxGraphChars = chars;
      if (ratio(chars) > maxDdlRatio) maxDdlRatio = ratio(chars);
      if (cappedChars > cappedMaxGraphChars) cappedMaxGraphChars = cappedChars;
      if (ratio(cappedChars) > cappedMaxDdlRatio) cappedMaxDdlRatio = ratio(cappedChars);
      const facts = auditEndpoints(schema);
      endpoints += facts.endpoints;
      endpointsInDdl += facts.inDdl;
      if (!facts.alreadyRendered) alreadyRendered = false;
    }
    charsTotal += audit.chars;
    cappedCharsTotal += audit.cappedChars;
    schemaQuestions += 1;
    if (coveredByTypes(refs, audit.paths)) {
      coveredQuestions += 1;
      if (multi) coveredMulti += 1;
    }
  }
  const questions = input.cases.length;
  return {
    questions,
    graphs,
    hops,
    multiHop: {
      questions: multiQuestions,
      sharePct: questions === 0 ? 0 : Math.round((multiQuestions / questions) * 10000) / 100,
      byGraph: multiByGraph,
    },
    distinctRelationTypes: refTypes.size,
    schemas: {
      heading: PATH_BLOCK_HEADING,
      graphs: cache.size,
      graphsWithPaths,
      totalPaths,
      cappedTotalPaths,
      maxGraphChars,
      meanCharsPerQuestion: schemaQuestions === 0 ? 0 : Math.round((charsTotal / schemaQuestions) * 100) / 100,
      maxDdlRatio: Math.round(maxDdlRatio * 1000) / 1000,
      schemaQuestions,
      cap: PATH_CAP,
      cappedMaxGraphChars,
      cappedMeanCharsPerQuestion: schemaQuestions === 0 ? 0 : Math.round((cappedCharsTotal / schemaQuestions) * 100) / 100,
      cappedMaxDdlRatio: Math.round(cappedMaxDdlRatio * 1000) / 1000,
      coveredQuestions,
      coveredMultiHopQuestions: coveredMulti,
      endpoints,
      endpointsInDdl,
      alreadyRendered: endpointsInDdl === endpoints && alreadyRendered,
    },
  };
}

/** The lines the report prints. */
export function describePathGap(report: PathGapReport): readonly string[] {
  const s = report.schemas;
  return [
    `path-gap: ${String(report.questions)} questions, hops 0 ${String(report.hops['0'])}, `
      + `1 ${String(report.hops['1'])}, 2 ${String(report.hops['2'])}, 3+ ${String(report.hops['3+'])}; `
      + `multi-hop ${String(report.multiHop.questions)} (${String(report.multiHop.sharePct)}%); `
      + `relation types ${String(report.distinctRelationTypes)}`,
    `  schemas: ${String(s.graphs)} loaded, ${String(s.totalPaths)} two-hop paths over `
      + `${String(s.graphsWithPaths)} graphs, max ${String(s.maxGraphChars)} chars, `
      + `mean ${String(s.meanCharsPerQuestion)} chars/question, max ddl ratio ${String(s.maxDdlRatio)}; `
      + `cap ${String(s.cap)}: max ${String(s.cappedMaxGraphChars)} chars, ratio ${String(s.cappedMaxDdlRatio)}; `
      + `covered ${String(s.coveredQuestions)} questions (${String(s.coveredMultiHopQuestions)} multi-hop)`,
    `  endpoints: ${String(s.endpoints)} declared, ${String(s.endpointsInDdl)} already rendered by schemaDdl `
      + `(${s.alreadyRendered ? 'no new endpoint bytes' : 'missing endpoint lines'})`,
  ];
}

export interface PathArgs {
  readonly corpus: string;
  readonly schemaDir: string;
  readonly out?: string;
}

const PATH_FLAGS: ReadonlySet<string> = new Set(['corpus', 'schema-dir', 'out']);

/** Parse the CLI flags; defaults point at the downloaded corpus and schema cache. */
export function parsePathArgs(argv: readonly string[]): PathArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) throw new Error(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!PATH_FLAGS.has(name)) throw new Error(`unknown flag ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  const out = values.get('out');
  return {
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    schemaDir: values.get('schema-dir') ?? DEFAULT_SCHEMA_DIR,
    ...(out === undefined ? {} : { out }),
  };
}

/** Load every `${graph}_schema.json` that exists in the directory. */
export function readSchemas(dir: string, graphs: Iterable<string>): Map<string, GraphSchema> {
  const schemas = new Map<string, GraphSchema>();
  for (const graph of new Set(graphs)) {
    const path = join(dir, `${graph}_schema.json`);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    schemas.set(graph, graphSchemaOfBench(JSON.parse(text) as BenchSchema));
  }
  return schemas;
}

/** Read the released corpus and available schemas; return the zero-call report. */
export function runPathGap(args: PathArgs): PathGapReport {
  const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
  const schemas = readSchemas(args.schemaDir, corpus.cases.map((one) => one.graph));
  return analysisOf({ cases: corpus.cases, schemas });
}

export interface PathDeps {
  readonly log?: (line: string) => void;
}

/** The tool; returns zero on success. */
export function main(argv: readonly string[], deps: PathDeps = {}): number {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parsePathArgs(argv);
  const report = runPathGap(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describePathGap(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
