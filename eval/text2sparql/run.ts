/**
 * The Spider4SPARQL board: Text2Sparql, read over the benchmark's own graphs.
 *
 * ## What this run does that the fixture run cannot
 *
 * `eval/graph/run.ts --suite sparql` measures an arm over twenty questions written here, against a
 * sixteen-triple graph written here. It answers a real question — does the arm write SPARQL that
 * returns the human's answer — and it has been saturated at 20/20 for several rounds, which means
 * it can no longer separate anything. The published board is 1,034 questions over twenty graphs
 * that this repository did not write, which is what a leaderboard row is.
 *
 * ## Three readings, in the order they decide anything
 *
 * 1. **Coverage.** How many of the twenty graphs the directory holds, and how many questions they
 *    carry. A board read over seventeen graphs is a number about seventeen graphs.
 * 2. **Gold replay.** Every gold query is executed against its own graph and the rows are counted.
 *    This is the instrument's self-test and it must be near-total: a gold query that will not parse
 *    means the corpus normaliser is wrong, and a gold query that returns nothing means the graph is
 *    missing or the namespace is wrong. Both are faults of the harness, and both would be
 *    indistinguishable from a model's mistakes if they were only counted as failures.
 * 3. **A reference row.** `--reference` scores a published system's answers with the same
 *    comparison this board uses. Reproducing the published execution accuracy is what makes the
 *    comparison trustworthy; see `reference.ts`.
 *
 * An arm of this repository is not dispatched from here yet, and the reading says so rather than
 * leaving a reader to assume the number is ours.
 *
 * ## One graph in memory at a time
 *
 * The corpus is grouped by graph and each group is read inside its own `open`/`close`, because the
 * twenty materialised graphs together are far larger than the questions about them and a runner
 * that held all twenty would be measuring the runner's memory. The cost is that the corpus is read
 * in graph order rather than index order; the gold results are used inside the group that produced
 * them, so nothing downstream depends on the order groups are visited in.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadPairs, pairsPerKg } from './corpus.js';
import type { SparqlPair } from './corpus.js';
import { accuracyOf, formatTally, sameResult, tallyOf } from './ea.js';
import type { Scored, Tally, Verdict } from './ea.js';
import { kgFilesIn, openKg } from './kg.js';
import { attribute, loadPredictions } from './reference.js';
import type { Prediction } from './reference.js';
import { runIfEntry } from '../graph/entry.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Where the workflow leaves the corpus, and where a local run is expected to. */
export const DEFAULT_CORPUS = resolve(ROOT, 'eval/.cache/spider4sparql/dev.json');

/** One executed statement, or the reason it did not run. */
export type Statement =
  | { readonly ok: true; readonly columns: readonly string[]; readonly rows: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly why: string };

export interface Args {
  readonly kgDir: string;
  readonly corpus: string;
  readonly reference?: string;
  readonly limit?: number;
  readonly out?: string;
}

/** The arguments, or the sentence that says which one is wrong. */
export function parseArgs(argv: readonly string[]): Args | string {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith('--')) return `unexpected argument ${flag}`;
    const name = flag.slice(2);
    if (!['kg-dir', 'corpus', 'reference', 'limit', 'out'].includes(name)) return `unknown flag ${flag}`;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return `${flag} needs a value`;
    values.set(name, value);
    index += 1;
  }
  const kgDir = values.get('kg-dir');
  if (kgDir === undefined) return '--kg-dir is required: the board is read over a directory of graphs';
  const limit = values.get('limit');
  const parsed = limit === undefined ? undefined : Number(limit);
  if (limit !== undefined && (parsed === undefined || !Number.isInteger(parsed) || parsed <= 0)) {
    return `--limit must be a positive integer, not ${limit}`;
  }
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    ...(values.get('reference') === undefined ? {} : { reference: values.get('reference')! }),
    ...(parsed === undefined ? {} : { limit: parsed }),
    ...(values.get('out') === undefined ? {} : { out: values.get('out')! }),
  };
}

/** The message a driver threw, as one line: a stack trace inside a reading is noise. */
function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0]!.slice(0, 300);
}

/**
 * Execute one statement, keeping the failure as a value.
 *
 * The reason travels with the verdict rather than being logged and lost, because the two buckets a
 * reading is read from — "the model cannot write this" and "this harness cannot run this" — are
 * told apart by nothing else.
 */
export async function runStatement(
  engine: { run: (statement: string) => Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> },
  statement: string,
): Promise<Statement> {
  try {
    const result = await engine.run(statement);
    return { ok: true, columns: result.columns, rows: result.rows };
  } catch (error) {
    return { ok: false, why: describe(error) };
  }
}

export interface Reading {
  readonly pairs: number;
  readonly graphs: number;
  readonly graphsFound: readonly string[];
  readonly graphsMissing: readonly string[];
  /** Graphs that are on disk and will not load, with the parser's sentence. */
  readonly graphsUnreadable: readonly { readonly name: string; readonly why: string }[];
  readonly replay: {
    readonly rows: number;
    readonly empty: number;
    readonly failed: number;
    readonly failures: readonly { readonly index: number; readonly kg: string; readonly why: string }[];
    readonly empties: readonly { readonly index: number; readonly kg: string }[];
  };
  readonly reference?: Tally & { readonly name: string; readonly unmatched: number; readonly accuracy: number };
}

/** Seconds since a timestamp, as the progress line reports them. */
function secondsSince(started: number): number {
  return (Date.now() - started) / 1000;
}

/** The pairs of one graph, in corpus order. */
function groupsOf(pairs: readonly SparqlPair[]): Map<string, SparqlPair[]> {
  const groups = new Map<string, SparqlPair[]>();
  for (const pair of pairs) {
    const key = pair.kg.toLowerCase();
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [pair]);
    else group.push(pair);
  }
  return groups;
}

/** The name a reference row is printed under. The file it came from is named by the workflow. */
const REFERENCE_NAME = 'gpt-3.5 zero-shot (published predictions)';

/**
 * Read the board.
 *
 * `limit` takes a prefix of the corpus rather than a sample, so two runs at the same limit are the
 * same question set and their difference is not a difference of sample.
 */
export async function main(argv: readonly string[], log: (line: string) => void): Promise<number> {
  const parsed = parseArgs(argv);
  if (typeof parsed === 'string') {
    log(parsed);
    return 2;
  }
  const pairs = loadPairs(parsed.corpus);
  const files = kgFilesIn(parsed.kgDir);
  const wanted = parsed.limit === undefined ? pairs : pairs.slice(0, parsed.limit);
  const inventory = pairsPerKg(pairs);
  const missing = inventory.filter(([kg]) => !files.has(kg.toLowerCase())).map(([kg]) => kg);
  log(
    `spider4sparql: ${String(pairs.length)} pairs over ${String(inventory.length)} graphs; `
    + `${String(files.size)} graphs on disk, ${String(missing.length)} missing`,
  );
  if (wanted.length !== pairs.length) log(`reading the first ${String(wanted.length)} pairs`);

  const attributed = predictionsByIndex(parsed.reference, wanted, log);
  const failures: { index: number; kg: string; why: string }[] = [];
  const empties: { index: number; kg: string }[] = [];
  const unreadable: { name: string; why: string }[] = [];
  const scored: Scored[] = [];
  let withRows = 0;

  // A line per graph, with the time it took. A board read is two thousand queries over twenty graphs
  // written by somebody else, and one of them can be expensive enough to look like a hang; without a
  // progress line the log cannot say which, and the only evidence left is a job that timed out.
  const groups = [...groupsOf(wanted)];
  for (const [position, [key, group]] of groups.entries()) {
    const started = Date.now();
    const file = files.get(key);
    if (file === undefined) {
      log(`[${String(position + 1)}/${String(groups.length)}] ${key}: ${String(group.length)} pairs, no graph on disk`);
      for (const pair of group) {
        failures.push({ index: pair.index, kg: pair.kg, why: 'the graph is not on disk' });
        if (attributed.has(pair.index)) {
          scored.push({ pair, verdict: { kind: 'unread', why: 'the graph is not on disk' } });
        }
      }
      continue;
    }
    // A graph that will not load is a fact about the archive, not a reason to abandon the other
    // nineteen. Its questions are counted unread with the parser's sentence, and the file is named
    // in `graphsUnreadable` — a board silently read over nineteen graphs is the failure this whole
    // module is written against.
    const engine = await openKg(file).catch((error: unknown) => {
      const why = describe(error);
      unreadable.push({ name: file.name, why });
      return undefined;
    });
    if (engine === undefined) {
      log(`[${String(position + 1)}/${String(groups.length)}] ${key}: ${String(group.length)} pairs, the graph did not load`);

      for (const pair of group) {
        failures.push({ index: pair.index, kg: pair.kg, why: unreadable.at(-1)!.why });
        if (attributed.has(pair.index)) {
          scored.push({ pair, verdict: { kind: 'unread', why: unreadable.at(-1)!.why } });
        }
      }
      continue;
    }
    try {
      for (const pair of group) {
        const result = await runStatement(engine, pair.gold);
        if (!result.ok) {
          failures.push({ index: pair.index, kg: pair.kg, why: result.why });
          if (attributed.has(pair.index)) {
            scored.push({ pair, verdict: { kind: 'unread', why: `the gold query did not run: ${result.why}` } });
          }
          continue;
        }
        if (result.rows.length === 0) empties.push({ index: pair.index, kg: pair.kg });
        else withRows += 1;
        const prediction = attributed.get(pair.index);
        if (prediction !== undefined) scored.push({ pair, verdict: await scoreOne(engine, result, prediction.query) });
      }
    } finally {
      await engine.close();
    }
    log(
      `[${String(position + 1)}/${String(groups.length)}] ${key}: ${String(group.length)} pairs in `
      + `${(secondsSince(started)).toFixed(1)}s`,
    );
  }

  log(
    `gold replay: ${String(withRows)} returned rows, ${String(empties.length)} returned nothing, `
    + `${String(failures.length)} failed to run`,
  );
  for (const item of unreadable) log(`unreadable: ${item.name} — ${item.why}`);
  for (const failure of failures.slice(0, 10)) {
    log(`  pair ${String(failure.index)} (${failure.kg}): ${failure.why}`);
  }
  if (failures.length > 10) log(`  … ${String(failures.length - 10)} more`);

  const reading: Reading = {
    pairs: pairs.length,
    graphs: inventory.length,
    graphsFound: [...files.keys()].sort(),
    graphsMissing: missing,
    graphsUnreadable: unreadable,
    replay: {
      rows: withRows,
      empty: empties.length,
      failed: failures.length,
      failures,
      empties,
    },
    ...(parsed.reference === undefined
      ? {}
      : { reference: referenceReading(scored, attributed.size, wanted.length, log) }),
  };

  if (parsed.out !== undefined) {
    mkdirSync(dirname(parsed.out), { recursive: true });
    writeFileSync(parsed.out, `${JSON.stringify(reading, null, 2)}\n`);
    log(`wrote ${parsed.out}`);
  }
  return 0;
}

/**
 * The published answers, keyed by the corpus row they answer.
 *
 * Attribution is done once, over the whole corpus, rather than graph by graph: a question repeated
 * within a graph is consumed in file order, and doing that inside a per-graph loop would reset the
 * queue at every graph boundary.
 */
function predictionsByIndex(
  path: string | undefined,
  wanted: readonly SparqlPair[],
  log: (line: string) => void,
): Map<number, Prediction> {
  if (path === undefined) return new Map();
  const matched = attribute(wanted, loadPredictions(path));
  if (matched.pairsWithoutPrediction > 0 || matched.predictionsWithoutPair > 0) {
    log(
      `attribution: ${String(matched.pairsWithoutPrediction)} pairs have no prediction, `
      + `${String(matched.predictionsWithoutPair)} predictions have no pair`,
    );
  }
  return new Map(matched.matched.map((item) => [item.pair.index, item.prediction]));
}

/** Whether one generated query answers the question its gold answers. */
async function scoreOne(
  engine: { run: (statement: string) => Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> },
  gold: Extract<Statement, { ok: true }>,
  query: string,
): Promise<Verdict> {
  const answer = await runStatement(engine, query);
  if (!answer.ok) return { kind: 'wrong', why: answer.why };
  return sameResult(gold, answer) ? { kind: 'correct' } : { kind: 'wrong', why: 'the answer differs from the human query' };
}

/**
 * The reference row, printed and returned.
 *
 * `unmatched` is stated beside the tally rather than folded into it, because a prediction that
 * answers no question in the corpus is not a wrong answer — it is a row the board could not place,
 * and a reader needs to know whether the published file and the corpus line up.
 */
function referenceReading(
  scored: readonly Scored[],
  paired: number,
  asked: number,
  log: (line: string) => void,
): Tally & { name: string; unmatched: number; accuracy: number } {
  const tally = tallyOf(scored);
  log(formatTally(REFERENCE_NAME, tally));
  return { ...tally, name: REFERENCE_NAME, unmatched: asked - paired, accuracy: accuracyOf(tally) };
}

// A dispatch runs this file and a test imports it, and round 314 shipped a runner that did nothing
// when executed because only the second case had been implemented. The guard is the shared one.
runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2), (line) => {
  console.log(line);
}));
