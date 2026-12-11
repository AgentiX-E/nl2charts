/**
 * The knowledge graphs a Spider4SPARQL question is asked over, found on disk and opened once.
 *
 * ## Where they come from, and why they are not in git
 *
 * The benchmark publishes 166 materialised graphs, one per database, as a single archive on a
 * hosting service — not in its repository and not in this one. The workflow that reads this board
 * downloads the dev archive, unpacks it, and hands the directory to this module; a local run
 * points at the same directory. Nothing here fetches anything, so a reading is reproducible from
 * the directory it names and from nothing else.
 *
 * ## The one naming fact that would otherwise fail silently
 *
 * The corpus names a graph `concert_singer`; the archive was written by a tool that prefixes every
 * database with `spider_`, so the file is `spider_concert_singer.ttl`. And the corpus is not
 * consistent about case — `cre_Doc_Template_Mgt` is a name in `dev.json`, `cre_doc_template_mgt`
 * is what the bootstrapper wrote. So a key is the file's stem, lower-cased, with one leading
 * `spider_` removed. Anything stricter produces a board where 84 questions are silently attributed
 * to a missing graph, and the reading blames the model.
 *
 * ## Two files for one graph is a refusal, not a choice
 *
 * If an archive unpacks both `spider_x.ttl` and `spider_X.nt`, the run cannot say which one a
 * number was computed over, and picking the first is how two rounds end up incomparable. The
 * directory refuses instead, naming both files.
 */
import { readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { GraphEngine } from '@agentix-e/nl2charts-node/graph';
import type { OntologyPredicate, OntologySchema } from '@agentix-e/nl2charts-spec';
import { openIsolatedKg } from './isolate.js';
import type { IsolatedOptions } from './isolate.js';

/** The serialisations a materialised graph is published in, and the parser each one asks for. */
const FORMATS = new Map<string, 'ttl' | 'nt' | 'nq'>([
  ['.ttl', 'ttl'],
  ['.nt', 'nt'],
  ['.nq', 'nq'],
]);

/** How deep the walk goes. An archive unpacks one level of directory, sometimes two. */
const MAX_DEPTH = 3;

/** One graph, on disk. */
export interface KgFile {
  /** The corpus's name for it: `concert_singer`. */
  readonly name: string;
  readonly path: string;
  readonly format: 'ttl' | 'nt' | 'nq';
}

/**
 * The key a graph is looked up by.
 *
 * Exported because the reading prints it when a described graph is not on disk, and the two must
 * agree character for character or the sentence names a graph nobody can find either.
 */
export function kgKeyOf(fileName: string): string {
  const stem = basename(fileName, extname(fileName)).toLowerCase();
  return stem.startsWith('spider_') ? stem.slice('spider_'.length) : stem;
}

/**
 * Directories and files an archive carries that are not its contents.
 *
 * A zip written on macOS holds `__MACOSX/._name` resource forks beside every real file, and those
 * forks are named like the files they shadow. Walking them would either shadow a real graph or
 * refuse the directory as ambiguous, both of which blame the data for the packer.
 */
function isMetadata(name: string): boolean {
  return name.startsWith('.') || name === '__MACOSX';
}

/** A file the walk accepted, with the parser its extension asked for — read once, never re-derived. */
interface Candidate {
  readonly path: string;
  readonly format: 'ttl' | 'nt' | 'nq';
}

function walk(dir: string, depth: number, found: Candidate[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (isMetadata(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_DEPTH) walk(path, depth + 1, found);
      continue;
    }
    const format = FORMATS.get(extname(entry.name).toLowerCase());
    if (format !== undefined) found.push({ path, format });
  }
}

/**
 * Every graph in a directory, keyed the way the corpus names it.
 *
 * An empty directory is an error rather than an empty map: a board read over zero graphs scores
 * zero and looks like a model that answered nothing, which is the most misleading reading a
 * harness can produce.
 */
export function kgFilesIn(dir: string): Map<string, KgFile> {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${dir} is not a directory of materialised graphs`);
  }
  const paths: Candidate[] = [];
  walk(dir, 0, paths);
  if (paths.length === 0) {
    throw new Error(
      `no .ttl, .nt or .nq file under ${dir}: the archive was not unpacked, or it holds a serialisation this reader does not load`,
    );
  }
  const byKey = new Map<string, KgFile>();
  // Sorted so the refusal below names the two files in a fixed order: an error message whose order
  // depends on readdir is a message two runs cannot compare.
  const ordered = [...paths].sort((left, right) => left.path.localeCompare(right.path));
  for (const candidate of ordered) {
    const name = kgKeyOf(candidate.path);
    const existing = byKey.get(name);
    if (existing !== undefined) {
      throw new Error(
        `${name} is on disk twice (${existing.path} and ${candidate.path}); a reading over one of them is not a reading`,
      );
    }
    byKey.set(name, { name, path: candidate.path, format: candidate.format });
  }
  return byKey;
}

/**
 * The sentence a parser gave, however deep the wrapper it arrived in.
 *
 * `createSparqlEngine` reports a parse failure as `NL2C_E_INVALID_INPUT` and keeps the parser's own
 * message as the cause, which is right for a caller that branches on a code and useless for the
 * person reading a runner's log: "the SPARQL fixture is not valid text/turtle" does not say where.
 * The corpus this reads is written by a tool this repository does not own, so the position is the
 * only clue there is.
 */
export function reasonOf(error: unknown): string {
  let current: unknown = error;
  let sentence = '';
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const line = message.split('\n')[0]!.trim();
    if (line.length > 0) sentence = line;
    current = current instanceof Error ? current.cause : undefined;
  }
  return sentence.slice(0, 300);
}

/**
 * The graphs whose file is zero bytes: on disk, and holding nothing.
 *
 * This is not a detail. `orchestra.ttl` in the published dev archive is an empty file, so all forty
 * of its questions have a blank answer — and a blank answer is what an execution comparison calls
 * equal to another blank answer. A reading that counted graphs on disk without counting the empty
 * ones would report `20 on disk, 0 missing` while a twentieth of the board was unanswerable.
 */
export function emptyGraphs(files: Map<string, KgFile>): string[] {
  const empty: string[] = [];
  for (const [name, file] of files) {
    if (statSync(file.path, { throwIfNoEntry: false })?.size === 0) empty.push(name);
  }
  return empty.sort();
}

/**
 * Open one graph as an engine. The caller closes it.
 *
 * A graph that will not load is an error rather than a skipped file: the board would silently be a
 * number about nineteen graphs, and the reason — an archive that is not what its extension says, a
 * truncated download, a serialisation this reader does not know — is exactly what a reader needs.
 *
 * The engine lives in a worker thread, because the corpus contains statements that a SPARQL engine
 * will not finish: see `isolate.ts` for the measured case. `statementMs` is the budget one
 * statement gets before it is stopped and the pair is counted unread.
 */
export async function openKg(file: KgFile, options: IsolatedOptions = {}): Promise<GraphEngine> {
  try {
    return await openIsolatedKg(file, options);
  } catch (error) {
    throw new Error(reasonOf(error), { cause: error });
  }
}

/** A column of one-row bindings, read as strings. */
function valuesOf(result: { readonly rows: readonly Record<string, unknown>[] }, column: string): string[] {
  const values: string[] = [];
  for (const row of result.rows) {
    const value = row[column];
    if (typeof value === 'string') values.push(value);
  }
  return values;
}

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

/**
 * The vocabulary a generator may draw on, read from the store it will run against.
 *
 * Four queries rather than a pass over the triples, because the store already has an index and a
 * graph of a hundred thousand triples is not something to hold in memory twice. `numeric` is
 * `isNumeric`, which asks the object's datatype and not its text — a `YEAR` stored as a string is
 * a string, and that is the fact a generator needs.
 *
 * No individuals are returned. The published baseline this module calibrates against does not put
 * any in its prompt either, so adding them would make the two numbers about different prompts.
 */
export async function ontologyOf(engine: GraphEngine, name: string): Promise<OntologySchema> {
  const classes = await engine.run('SELECT DISTINCT ?c WHERE { ?s a ?c }');
  const predicates = await engine.run(`SELECT DISTINCT ?p WHERE { ?s ?p ?o FILTER(?p != <${RDF_TYPE}>) }`);
  const numeric = await engine.run(
    `SELECT DISTINCT ?p WHERE { ?s ?p ?o FILTER(?p != <${RDF_TYPE}> && isNumeric(?o)) }`,
  );
  const numericNames = new Set(valuesOf(numeric, 'p'));
  const seen = new Set(valuesOf(predicates, 'p'));
  for (const property of numericNames) seen.add(property);
  return {
    name,
    classes: [...new Set(valuesOf(classes, 'c'))].sort(),
    predicates: [...seen]
      .sort()
      .map((property): OntologyPredicate => ({ name: property, numeric: numericNames.has(property) })),
  };
}
