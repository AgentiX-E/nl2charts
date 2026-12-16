/**
 * The zero-call case for the next Text2SPARQL prompt mechanism.
 *
 * The five SPARQL axes closed so far are all post-hoc rewrites of frozen answers. The next
 * candidates are prompt shaped: a type-constrained property hint and an empirical multi-hop
 * pattern block. Both are cheap to measure without a model call, and one of them turns out to be
 * already shipped: `schemaDdl(schemaOf(ontology), 'sparql')` already writes the target class of
 * every object predicate (`from :owner to :target`) and the numeric flag, so a "type hint" would
 * repeat bytes the model reads today.
 *
 * What is not shipped is an ordered join path: the schema names each object property's target,
 * but a question that needs two joins has to assemble the chain itself. This tool measures the
 * dev split's headroom for that block before anything is paid for:
 *
 * - It reads the frozen dissection (`eval/baseline/spider4sparql-failures.json`) for each
 *   question's bucket rather than re-executing the 1,034 answers; the bucket table is the one the
 *   board counted, so a second scorer cannot disagree with it.
 * - It parses the gold query's predicate references through the ontology to count distinct
 *   object-property edges (the two-hop and deeper questions) and classifies them by frozen bucket.
 * - It renders the exact two-hop path block from the ontology for every graph, measures its
 *   characters, and counts how many questions and failures contain a consecutive pair of object
 *   edges that the block names.
 *
 * Nothing in the block is read from a gold query: paths come from the ontology's object properties
 * and their target classes. The gold query is used only to measure coverage, never as prompt text.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { schemaDdl } from '@agentix-e/nl2charts-ai/graph';
import { runIfEntry } from '../graph/entry.js';
import { kgFilesIn } from './kg.js';
import { queryName, readOntology, schemaOf } from './ontology.js';
import type { Ontology, OntologyProperty } from './ontology.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** The heading the multi-hop block would add after the schema description. */
export const PATH_BLOCK_HEADING = 'Two-hop join paths over the schema (each step follows an object property to its target class):';

/** The questions' dev corpus and frozen bucket table, as committed and downloaded. */
export const DEFAULT_CORPUS = resolve(ROOT, 'eval/.cache/spider4sparql/dev.json');
export const DEFAULT_KG_DIR = resolve(ROOT, 'eval/.cache/spider4sparql/kg');
export const DEFAULT_FAILURES = resolve(ROOT, 'eval/baseline/spider4sparql-failures.json');

/** One predicate reference a query writes: `singer\#name` or `<http://valuenet/ontop/singer#name>`. */
export interface PredicateRef {
  readonly owner: string;
  readonly name: string;
}

/**
 * Every predicate reference in a query, in query order.
 *
 * Two spellings occur in the corpus and both are read: the prefixed name with the escaped hash
 * (`:singer\#name`), with an optional prefix (`c:concert\#year`), and the full IRI. A class name
 * (`:singer`) carries no `#` and is therefore not a property reference.
 */
export function predicateRefs(query: string): readonly PredicateRef[] {
  const refs: PredicateRef[] = [];
  const pattern = /<http:\/\/valuenet\/ontop\/([^>#]+)#([^>]+)>|(?:[A-Za-z_][A-Za-z0-9_]*)?:([A-Za-z_][A-Za-z0-9_]*)\\?#([A-Za-z0-9_-]+)/gu;
  for (const match of query.matchAll(pattern)) {
    const owner = match[1] ?? match[3];
    const name = match[2] ?? match[4];
    if (owner !== undefined && name !== undefined) refs.push({ owner, name });
  }
  return refs;
}

/** One object-property edge as the ontology types it: `owner#name` from `owner` to `target`. */
export interface ObjectEdge {
  readonly owner: string;
  readonly name: string;
  readonly target: string;
}

/** What parsing a gold query against its graph's ontology found. */
export interface EdgeScan {
  readonly edges: readonly ObjectEdge[];
  readonly known: number;
  readonly unknown: number;
}

/** Count the query's predicate references that the graph's own ontology knows, and keep its joins. */
export function scanEdges(query: string, ontology: Ontology): EdgeScan {
  const byKey = new Map<string, OntologyProperty>();
  for (const property of ontology.properties) {
    byKey.set(`${property.owner}#${property.name}`, property);
  }
  const edges: ObjectEdge[] = [];
  let known = 0;
  let unknown = 0;
  for (const ref of predicateRefs(query)) {
    const property = byKey.get(`${ref.owner}#${ref.name}`);
    if (property === undefined) {
      unknown += 1;
      continue;
    }
    known += 1;
    if (property.kind === 'object' && property.target !== undefined) {
      edges.push({ owner: property.owner, name: property.name, target: property.target });
    }
  }
  return { edges, known, unknown };
}

/** One two-hop path from the schema: `from -first-> mid -second-> to`. */
export interface TwoHopPath {
  readonly from: string;
  readonly firstOwner: string;
  readonly first: string;
  readonly mid: string;
  readonly secondOwner: string;
  readonly second: string;
  readonly to: string;
  /** Stable identity used to match a pair of consecutive gold edges against this path. */
  readonly key: string;
}

/** The directed two-hop paths the ontology's object properties define, in property order. */
export function twoHopPaths(ontology: Ontology): readonly TwoHopPath[] {
  type TypedEdge = { readonly owner: string; readonly name: string; readonly target: string };
  const objectEdges: TypedEdge[] = [];
  for (const property of ontology.properties) {
    if (property.kind !== 'object' || property.target === undefined) continue;
    objectEdges.push({ owner: property.owner, name: property.name, target: property.target });
  }
  const byOwner = new Map<string, TypedEdge[]>();
  for (const edge of objectEdges) {
    const list = byOwner.get(edge.owner) ?? [];
    list.push(edge);
    byOwner.set(edge.owner, list);
  }
  const seen = new Set<string>();
  const paths: TwoHopPath[] = [];
  for (const first of objectEdges) {
    for (const second of byOwner.get(first.target) ?? []) {
      const key = `${first.owner}#${first.name}|${second.owner}#${second.name}|${second.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      paths.push({
        from: first.owner,
        firstOwner: first.owner,
        first: first.name,
        mid: first.target,
        secondOwner: second.owner,
        second: second.name,
        to: second.target,
        key,
      });
    }
  }
  return paths;
}

/** One path as the prompt would print it, with the corpus's escaped property spelling. */
export function pathText(path: TwoHopPath): string {
  const first = queryName({ owner: path.firstOwner, name: path.first });
  const second = queryName({ owner: path.secondOwner, name: path.second });
  return `:${path.from} -${first}-> :${path.mid} -${second}-> :${path.to}`;
}

/** The block appended after the schema, or the empty string when the schema has no two-hop path. */
export function renderPathBlock(ontology: Ontology): string {
  const paths = twoHopPaths(ontology);
  if (paths.length === 0) return '';
  return [PATH_BLOCK_HEADING, ...paths.map((path) => `  ${pathText(path)}`)].join('\n');
}

/**
 * Whether a query's object edges contain a consecutive two-hop chain the block names.
 *
 * A chain needs the first edge's target to equal the second edge's owner; the pair's identity is
 * the same key `twoHopPaths` produces, so a property repeated twice only matches a real self-path.
 */
export function hasCoveredChain(
  edges: readonly ObjectEdge[],
  paths: readonly TwoHopPath[],
): boolean {
  if (paths.length === 0 || edges.length < 2) return false;
  const keys = new Set(paths.map((path) => path.key));
  for (let left = 0; left < edges.length; left += 1) {
    for (let right = 0; right < edges.length; right += 1) {
      if (left === right) continue;
      const first = edges[left] as ObjectEdge;
      const second = edges[right] as ObjectEdge;
      if (first.target !== second.owner) continue;
      if (keys.has(`${first.owner}#${first.name}|${second.owner}#${second.name}|${second.target}`)) {
        return true;
      }
    }
  }
  return false;
}

/** The four non-empty hop buckets a gold query can fall in. */
export type HopBucket = '0' | '1' | '2' | '3+';

/** How the type facts the candidate hint would state already travel in the product prompt. */
export interface TypeFactAudit {
  readonly objectProperties: number;
  readonly withTarget: number;
  readonly directionLinesInDdl: number;
  readonly alreadyRendered: boolean;
}

/** Count whether every typed object predicate is already written with `from`/`to` in the prompt. */
export function auditTypeFacts(ontology: Ontology, name: string): TypeFactAudit {
  const ddl = schemaDdl(schemaOf(ontology, name), 'sparql');
  let objectProperties = 0;
  let withTarget = 0;
  let directionLinesInDdl = 0;
  for (const property of ontology.properties) {
    if (property.kind !== 'object') continue;
    objectProperties += 1;
    if (property.target === undefined) continue;
    withTarget += 1;
    const iri = `<http://valuenet/ontop/${property.owner}#${property.name}>`;
    const line = ddl.split('\n').find((entry) => entry.includes(iri));
    if (line !== undefined && line.includes(` to http://valuenet/ontop/${property.target}`)) {
      directionLinesInDdl += 1;
    }
  }
  return {
    objectProperties,
    withTarget,
    directionLinesInDdl,
    alreadyRendered: directionLinesInDdl === withTarget,
  };
}

/** One dev question's corpus row as this tool reads it. */
export interface HintCorpusRow {
  readonly kg_name: string;
  readonly query: string;
}

/** The report, printed and written as JSON. */
export interface HintGapReport {
  readonly questions: number;
  readonly buckets: Readonly<Record<string, number>>;
  readonly hops: Readonly<Record<HopBucket, number>>;
  readonly joins: {
    readonly knownRefs: number;
    readonly unknownRefs: number;
    readonly questionsWithObjectEdge: number;
    readonly questionsWithTwoObjectEdges: number;
    readonly failuresWithTwoObjectEdges: number;
  };
  readonly multiByBucket: Readonly<Record<string, number>>;
  readonly pathBlock: {
    readonly heading: string;
    readonly graphs: number;
    readonly graphsWithPaths: number;
    readonly totalPaths: number;
    readonly maxGraphChars: number;
    readonly meanCharsPerQuestion: number;
    readonly maxDdlRatio: number;
    readonly coveredQuestions: number;
    readonly coveredFailures: number;
    readonly coveredByBucket: Readonly<Record<string, number>>;
  };
  readonly typeFacts: {
    readonly objectProperties: number;
    readonly withTarget: number;
    readonly directionLinesInDdl: number;
    readonly alreadyRendered: boolean;
  };
  readonly bar: {
    readonly minDeltaPp: number;
    readonly questions: number;
    readonly netWins: number;
  };
}

/** A bucket tally as a plain object with stable keys. */
function count(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

/** Build the report from a corpus, its graph ontologies and the frozen bucket assignments. */
export function analysisOf(input: {
  readonly corpus: readonly HintCorpusRow[];
  readonly ontologies: ReadonlyMap<string, Ontology>;
  readonly buckets: ReadonlyMap<number, string>;
}): HintGapReport {
  const buckets: Record<string, number> = {};
  const hops: Record<HopBucket, number> = { '0': 0, '1': 0, '2': 0, '3+': 0 };
  const multiByBucket: Record<string, number> = {};
  const coveredByBucket: Record<string, number> = {};
  let knownRefs = 0;
  let unknownRefs = 0;
  let questionsWithObjectEdge = 0;
  let questionsWithTwoObjectEdges = 0;
  let failuresWithTwoObjectEdges = 0;
  let coveredQuestions = 0;
  let coveredFailures = 0;
  let charsTotal = 0;
  let maxGraphChars = 0;
  let maxDdlRatio = 0;
  const graphAudit = new Map<string, { readonly chars: number; readonly paths: number; readonly pathsList: readonly TwoHopPath[] }>();
  let pathsTotal = 0;
  let graphsWithPaths = 0;
  let totalObjectProperties = 0;
  let totalWithTarget = 0;
  let totalDirectionLines = 0;

  for (const [position, row] of input.corpus.entries()) {
    const key = row.kg_name.toLowerCase();
    const ontology = input.ontologies.get(key);
    if (ontology === undefined) throw new Error(`hint-gap: no ontology for graph '${row.kg_name}'`);
    let audit = graphAudit.get(key);
    if (audit === undefined) {
      const paths = twoHopPaths(ontology);
      const block = renderPathBlock(ontology);
      audit = { chars: block.length, paths: paths.length, pathsList: paths };
      graphAudit.set(key, audit);
      pathsTotal += paths.length;
      if (paths.length > 0) graphsWithPaths += 1;
      if (block.length > maxGraphChars) maxGraphChars = block.length;
      const ddlChars = schemaDdl(schemaOf(ontology, key), 'sparql').length;
      if (ddlChars > 0 && block.length / ddlChars > maxDdlRatio) maxDdlRatio = block.length / ddlChars;
      const facts = auditTypeFacts(ontology, key);
      totalObjectProperties += facts.objectProperties;
      totalWithTarget += facts.withTarget;
      totalDirectionLines += facts.directionLinesInDdl;
    }
    charsTotal += audit.chars;
    const bucket = input.buckets.get(position + 1) ?? 'unassigned';
    count(buckets, bucket);
    const scan = scanEdges(row.query, ontology);
    knownRefs += scan.known;
    unknownRefs += scan.unknown;
    const distinct = new Set(scan.edges.map((edge) => `${edge.owner}#${edge.name}->${edge.target}`));
    const hopBucket: HopBucket = distinct.size >= 3 ? '3+' : (String(distinct.size) as HopBucket);
    hops[hopBucket] += 1;
    const multi = distinct.size >= 2;
    if (distinct.size >= 1) questionsWithObjectEdge += 1;
    if (multi) {
      questionsWithTwoObjectEdges += 1;
      count(multiByBucket, bucket);
      if (bucket !== 'equal') failuresWithTwoObjectEdges += 1;
    }
    if (hasCoveredChain(scan.edges, audit.pathsList)) {
      coveredQuestions += 1;
      count(coveredByBucket, bucket);
      if (bucket !== 'equal') coveredFailures += 1;
    }
  }
  const questions = input.corpus.length;
  return {
    questions,
    buckets,
    hops,
    joins: {
      knownRefs,
      unknownRefs,
      questionsWithObjectEdge,
      questionsWithTwoObjectEdges,
      failuresWithTwoObjectEdges,
    },
    multiByBucket,
    pathBlock: {
      heading: PATH_BLOCK_HEADING,
      graphs: graphAudit.size,
      graphsWithPaths,
      totalPaths: pathsTotal,
      maxGraphChars,
      meanCharsPerQuestion: questions === 0 ? 0 : Math.round((charsTotal / questions) * 100) / 100,
      maxDdlRatio: Math.round(maxDdlRatio * 1000) / 1000,
      coveredQuestions,
      coveredFailures,
      coveredByBucket,
    },
    typeFacts: {
      objectProperties: totalObjectProperties,
      withTarget: totalWithTarget,
      directionLinesInDdl: totalDirectionLines,
      alreadyRendered: totalDirectionLines === totalWithTarget,
    },
    bar: {
      minDeltaPp: 1.0,
      questions,
      netWins: Math.ceil(questions / 100),
    },
  };
}

/** The lines the report prints. */
export function describeHintGap(report: HintGapReport): readonly string[] {
  const block = report.pathBlock;
  return [
    `hint-gap: ${String(report.questions)} questions; hops 0 ${String(report.hops['0'])}, 1 ${String(report.hops['1'])}, `
      + `2 ${String(report.hops['2'])}, 3+ ${String(report.hops['3+'])}; `
      + `multi-edge ${String(report.joins.questionsWithTwoObjectEdges)} `
      + `(failures ${String(report.joins.failuresWithTwoObjectEdges)})`,
    `  schema paths: ${String(block.totalPaths)} two-hop paths over ${String(block.graphs)} graphs `
      + `(${String(block.graphsWithPaths)} with paths), max ${String(block.maxGraphChars)} chars, `
      + `mean ${String(block.meanCharsPerQuestion)} chars/question; covered `
      + `${String(block.coveredQuestions)} questions / ${String(block.coveredFailures)} failures`,
    `  type facts: ${String(report.typeFacts.objectProperties)} object properties, `
      + `${String(report.typeFacts.withTarget)} typed, `
      + `${String(report.typeFacts.directionLinesInDdl)} already rendered with from/to in schemaDdl `
      + `(${report.typeFacts.alreadyRendered ? 'no new bytes' : 'missing direction lines'})`,
    `  bar: +${report.bar.minDeltaPp.toFixed(1)}pp = ${String(report.bar.netWins)} net of ${String(report.bar.questions)}; `
      + `multi-hop failures ${String(report.joins.failuresWithTwoObjectEdges)}, `
      + `path-covered failures ${String(block.coveredFailures)}`,
  ];
}

export interface HintArgs {
  readonly kgDir: string;
  readonly corpus: string;
  readonly failures: string;
  readonly out?: string;
}

const HINT_FLAGS: ReadonlySet<string> = new Set(['kg-dir', 'corpus', 'failures', 'out']);

/** Parse the CLI flags; defaults point at the checked-in corpus and frozen dissection. */
export function parseHintArgs(argv: readonly string[]): HintArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) throw new Error(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!HINT_FLAGS.has(name)) throw new Error(`unknown flag ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  const out = values.get('out');
  return {
    kgDir: values.get('kg-dir') ?? DEFAULT_KG_DIR,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    failures: values.get('failures') ?? DEFAULT_FAILURES,
    ...(out === undefined ? {} : { out }),
  };
}

function ontologiesOf(kgDir: string, wanted: ReadonlySet<string>): Map<string, Ontology> {
  const files = kgFilesIn(kgDir);
  const result = new Map<string, Ontology>();
  for (const key of wanted) {
    const file = files.get(key);
    if (file === undefined) throw new Error(`hint-gap: no graph file for '${key}'`);
    result.set(key, readOntology(readFileSync(file.path, 'utf8')));
  }
  return result;
}

/** Read the corpus, the frozen bucket table and the graphs; return the zero-call report. */
export function runHintGap(args: HintArgs): HintGapReport {
  const rawCorpus = JSON.parse(readFileSync(args.corpus, 'utf8')) as unknown;
  if (!Array.isArray(rawCorpus)) throw new Error(`${args.corpus} is not a list of questions`);
  const corpus: HintCorpusRow[] = rawCorpus.map((row, index) => {
    const record = row as Record<string, unknown>;
    if (typeof record.kg_name !== 'string' || typeof record.query !== 'string') {
      throw new Error(`${args.corpus}[${String(index)}] needs kg_name and query strings`);
    }
    return { kg_name: record.kg_name, query: record.query };
  });
  const rawFailures = JSON.parse(readFileSync(args.failures, 'utf8')) as { assignments?: unknown };
  if (!Array.isArray(rawFailures.assignments)) {
    throw new Error(`${args.failures} carries no assignments list`);
  }
  const buckets = new Map<number, string>();
  for (const entry of rawFailures.assignments) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'number' || typeof entry[1] !== 'string') {
      throw new Error(`${args.failures} has a malformed assignment`);
    }
    buckets.set(entry[0], entry[1]);
  }
  const wanted = new Set(corpus.map((row) => row.kg_name.toLowerCase()));
  const ontologies = ontologiesOf(args.kgDir, wanted);
  return analysisOf({ corpus, ontologies, buckets });
}

export interface HintDeps {
  readonly log?: (line: string) => void;
}

/** The tool; returns zero on success. */
export function main(argv: readonly string[], deps: HintDeps = {}): number {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseHintArgs(argv);
  const report = runHintGap(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describeHintGap(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
