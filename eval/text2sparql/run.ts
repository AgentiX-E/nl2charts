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
 * An arm of this repository is written by `arm.ts` into a file of the same shape as a published
 * prediction file, and scored here through `--reference` with `--label`, so there is no second
 * definition of "correct" in this directory: the row that is ours differs from the reference row only
 * by the file it reads. What this module does not do is generate: a reading of our own answers and a
 * reading of somebody else's are the same code path, which is the point.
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
import { loadPairs, normaliseGold, pairsPerKg } from './corpus.js';
import type { SparqlPair } from './corpus.js';
import { accuracyOf, formatTally, sameResult, tallyOf } from './ea.js';
import type { Scored, Tally, Verdict } from './ea.js';
import { readFileSync } from 'node:fs';
import { absentPredicates, ConformanceTally, predicatesHeld } from './conformance.js';
import type { Conformance } from './conformance.js';
import { emptyGraphs, kgFilesIn, openKg } from './kg.js';
import { DEFAULT_STATEMENT_MS, isStatementStopped } from './isolate.js';
import { attribute, loadPredictions } from './reference.js';
import type { Prediction } from './reference.js';
import { runIfEntry } from '../graph/entry.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Where the workflow leaves the corpus, and where a local run is expected to. */
export const DEFAULT_CORPUS = resolve(ROOT, 'eval/.cache/spider4sparql/dev.json');

/** One executed statement, or the reason it did not run. */
export type Statement =
  | { readonly ok: true; readonly columns: readonly string[]; readonly rows: readonly Record<string, unknown>[] }
  | {
      readonly ok: false;
      readonly why: string;
      /** True when the statement was stopped for overrunning its budget rather than failing. */
      readonly stopped?: true;
    };

export interface Args {
  readonly kgDir: string;
  readonly corpus: string;
  readonly reference?: string;
  readonly limit?: number;
  readonly out?: string;
  /**
   * What to call the scored row.
   *
   * The file being scored is not always the benchmark's: an arm of this repository writes its answers
   * in the same shape, and a reading that labelled them `gpt-3.5 zero-shot` would attribute our
   * score to a system that never ran. The default is the published file's name because that is what
   * the option was added for.
   */
  readonly label?: string;
  /** Milliseconds one statement may run for before it is stopped. */
  readonly statementMs?: number;
  /**
   * Where to write one verdict per question.
   *
   * A reading is four counters, and a pair of readings is a four-cell table that counters cannot
   * build: two runs of one arm agreeing on 966 questions is a fact about the 41 they disagree on.
   * Writing the verdicts is what lets `pair.ts` compute that table later, from files, without
   * re-running either arm.
   */
  readonly verdicts?: string;
}

/**
 * The arguments, or the sentence that says which one is wrong.
 *
 * `--statement-budget` is in seconds because that is the unit a person reading a log thinks in, and
 * it accepts zero because zero is a real instruction — `main` then reads every pair and runs none,
 * which is how the budget itself is tested without waiting thirty seconds for a slow statement.
 */
export function parseArgs(argv: readonly string[]): Args | string {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith('--')) return `unexpected argument ${flag}`;
    const name = flag.slice(2);
    if (!['kg-dir', 'corpus', 'reference', 'limit', 'out', 'label', 'statement-budget', 'verdicts'].includes(name)) {
      return `unknown flag ${flag}`;
    }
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
  const budget = values.get('statement-budget');
  const seconds = budget === undefined ? undefined : Number(budget);
  if (budget !== undefined && (seconds === undefined || !Number.isFinite(seconds) || seconds < 0)) {
    return `--statement-budget must be a number of seconds, not ${budget}`;
  }
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    ...(values.get('reference') === undefined ? {} : { reference: values.get('reference')! }),
    ...(parsed === undefined ? {} : { limit: parsed }),
    ...(values.get('out') === undefined ? {} : { out: values.get('out')! }),
    ...(values.get('label') === undefined ? {} : { label: values.get('label')! }),
    ...(seconds === undefined ? {} : { statementMs: Math.round(seconds * 1000) }),
    ...(values.get('verdicts') === undefined ? {} : { verdicts: values.get('verdicts')! }),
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
    const why = describe(error);
    return isStatementStopped(error) ? { ok: false, why, stopped: true } : { ok: false, why };
  }
}

export interface Reading {
  readonly pairs: number;
  readonly graphs: number;
  readonly graphsFound: readonly string[];
  readonly graphsMissing: readonly string[];
  /** Graphs on disk whose file is zero bytes: read as an empty graph, and named as one. */
  readonly graphsEmpty: readonly string[];
  /** Graphs that are on disk and will not load, with the parser's sentence. */
  readonly graphsUnreadable: readonly { readonly name: string; readonly why: string }[];
  readonly replay: {
    readonly rows: number;
    readonly empty: number;
    readonly failed: number;
    readonly failures: readonly { readonly index: number; readonly kg: string; readonly why: string }[];
    readonly empties: readonly { readonly index: number; readonly kg: string }[];
  };
  /** The budget one statement was given, and how many overran it. */
  readonly budget: { readonly statementMs: number; readonly stopped: number };
  /** Whether the corpus and the archive are about the same vocabulary. */
  readonly conformance: Conformance;
  readonly reference?: Tally & {
    readonly name: string;
    readonly unmatched: number;
    readonly accuracy: number;
    /**
     * The same number as a percentage of 100, rounded to four places.
     *
     * Written here rather than divided by a reader, because a leaderboard column quotes a percentage
     * and the artifact holds a fraction: `bench:coverage` reads one number out of a file and checks it
     * is between 0 and 100, and a registry entry that pointed at the fraction would either fail that
     * check or print 0.46 as "0.46%". One division, done where the number is produced.
     */
    readonly accuracyPercent: number;
    /** Of the correct answers, how many answered a question whose gold returned no rows. */
    readonly correctOverEmpty: number;
    /** How many of the scored questions have a gold that returned no rows. */
    readonly blankGolds: number;
    /**
     * The same reading with the unjudgeable questions taken out of the denominator.
     *
     * 118 of the 1,034 dev golds return no rows on this archive, and 40 of those sit on a graph whose
     * file holds no triples at all. On those questions "an answer that returns nothing is correct" is
     * not a measurement — it is the only answer the store can give — so a reader comparing two
     * systems needs both numbers: the full denominator, which is what the published rows quote, and
     * this one, which is the fraction of questions either system could be judged on. Neither is the
     * whole truth and reporting one of them alone is how a blank answer becomes a point.
     */
    readonly judgeable: {
      readonly correct: number;
      readonly scored: number;
      /** As a percentage of 100, rounded to four places, for the same reason as above. */
      readonly accuracyPercent: number;
    };
  };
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

/** The label a verdict file carries when the run scored nobody: a run for the gold replay alone. */
const NO_PREDICTION_SCORED = 'no prediction scored';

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
  const empty = emptyGraphs(files);
  log(
    `spider4sparql: ${String(pairs.length)} pairs over ${String(inventory.length)} graphs; `
    + `${String(files.size)} graphs on disk${empty.length === 0 ? '' : ` (${String(empty.length)} empty)`}, `
    + `${String(missing.length)} missing`,
  );
  for (const name of empty) log(`empty: ${name} — the file on disk holds no triples`);
  if (wanted.length !== pairs.length) log(`reading the first ${String(wanted.length)} pairs`);

  const attributed = predictionsByIndex(parsed.reference, wanted, log);
  const failures: { index: number; kg: string; why: string }[] = [];
  const empties: { index: number; kg: string }[] = [];
  const unreadable: { name: string; why: string }[] = [];
  const scored: Scored[] = [];
  const conformance = new ConformanceTally();
  let withRows = 0;
  let stopped = 0;

  // A line per graph, with the time it took. A board read is two thousand queries over twenty graphs
  // written by somebody else, and one of them can be expensive enough to look like a hang; without a
  // progress line the log cannot say which, and the only evidence left is a job that timed out.
  const groups = [...groupsOf(wanted)];
  for (const [position, [key, group]] of groups.entries()) {
    const started = Date.now();
    const file = files.get(key);
    if (file === undefined) {
      log(`[${String(position + 1)}/${String(groups.length)}] ${key}: ${String(group.length)} pairs, no graph on disk`);
      // No text, so nothing to compare a query against: these pairs are unjudged rather than
      // conforming, because zero would be a claim and this is the absence of one.
      conformance.skip(group.length);
      for (const pair of group) {
        failures.push({ index: pair.index, kg: pair.kg, why: 'the graph is not on disk' });
        if (attributed.has(pair.index)) {
          scored.push({ pair, verdict: { kind: 'unread', why: 'the graph is not on disk' } });
        }
      }
      continue;
    }
    // The graph's text, for the one question an engine cannot answer: does it hold the predicate
    // the query names. Read before the engine, because the answer does not depend on it — a graph
    // that will not parse still has a vocabulary, and its pairs still belong in the count. Dropped
    // at the end of the group, like the store it describes.
    const text = readFileSync(file.path, 'utf8');
    const held = predicatesHeld(text);
    // A graph that will not load is a fact about the archive, not a reason to abandon the other
    // nineteen. Its questions are counted unread with the parser's sentence, and the file is named
    // in `graphsUnreadable` — a board silently read over nineteen graphs is the failure this whole
    // module is written against.
    const engine = await openKg(file, parsed.statementMs === undefined ? {} : { statementMs: parsed.statementMs }).catch(
      (error: unknown) => {
        const why = describe(error);
        unreadable.push({ name: file.name, why });
        return undefined;
      },
    );
    if (engine === undefined) {
      log(`[${String(position + 1)}/${String(groups.length)}] ${key}: ${String(group.length)} pairs, the graph did not load`);

      for (const pair of group) {
        // The statement never ran, so whether the gold would have returned nothing is unknown: the
        // pair counts as naming an absent predicate, and not as a blank one.
        conformance.add(absentPredicates(pair.gold, held), false);
        failures.push({ index: pair.index, kg: pair.kg, why: unreadable.at(-1)!.why });
        if (attributed.has(pair.index)) {
          scored.push({ pair, verdict: { kind: 'unread', why: unreadable.at(-1)!.why } });
        }
      }
      continue;
    }
    try {
      for (const pair of group) {
        // Read here rather than after the statement, so a stopped or unparseable gold is still
        // counted: the vocabulary is a fact about the pair of archives, and it does not stop being
        // one because the query failed to run.
        const absent = absentPredicates(pair.gold, held);
        const result = await runStatement(engine, pair.gold);
        if (!result.ok) {
          if (result.stopped === true) stopped += 1;
          conformance.add(absent, false);
          failures.push({ index: pair.index, kg: pair.kg, why: result.why });
          if (attributed.has(pair.index)) {
            scored.push({ pair, verdict: { kind: 'unread', why: `the gold query did not run: ${result.why}` } });
          }
          continue;
        }
        if (result.rows.length === 0) empties.push({ index: pair.index, kg: pair.kg });
        else withRows += 1;
        conformance.add(absent, result.rows.length === 0);
        const prediction = attributed.get(pair.index);
        if (prediction !== undefined) {
          const scored1 = await scoreOne(engine, result, prediction.query);
          if (scored1.stopped) stopped += 1;
          scored.push({ pair, verdict: scored1.verdict });
        }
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
  // Said on its own line, because a stopped statement and an unparseable one land in the same
  // failure list and a reader needs to know whether the count is about the corpus or about us.
  const vocabulary = conformance.reading();
  if (vocabulary.pairsUsingAbsent > 0) {
    log(
      `conformance: ${String(vocabulary.pairsUsingAbsent)} pairs name a predicate their graph does not hold, `
      + `${String(vocabulary.blankGoldsUsingAbsent)} of them with a blank gold — ${vocabulary.examples.join(', ')}`,
    );
  }
  // Said rather than folded in: a pair with no graph text is not evidence of conformance, and the
  // count above is a sentence about the corpus only if the reader knows how much of it was read.
  if (vocabulary.unjudged > 0) {
    log(`conformance: ${String(vocabulary.unjudged)} pairs not judged — the graph text is not on disk`);
  }
  const statementMs = parsed.statementMs ?? DEFAULT_STATEMENT_MS;
  if (stopped > 0) {
    log(`budget: ${String(stopped)} statements ran longer than ${String(statementMs)}ms and were stopped`);
  }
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
    graphsEmpty: empty,
    graphsUnreadable: unreadable,
    replay: {
      rows: withRows,
      empty: empties.length,
      failed: failures.length,
      failures,
      empties,
    },
    budget: { statementMs, stopped },
    conformance: vocabulary,
    ...(parsed.reference === undefined
      ? {}
      : { reference: referenceReading(scored, attributed.size, wanted.length, empties, parsed.label ?? REFERENCE_NAME, log) }),
  };

  if (parsed.out !== undefined) {
    mkdirSync(dirname(parsed.out), { recursive: true });
    writeFileSync(parsed.out, `${JSON.stringify(reading, null, 2)}\n`);
    log(`wrote ${parsed.out}`);
  }
  if (parsed.verdicts !== undefined) {
    const verdicts = [...scored]
      .sort((left, right) => left.pair.index - right.pair.index)
      .map((item) => ({
        index: item.pair.index,
        kg: item.pair.kg,
        kind: item.verdict.kind,
        ...(item.verdict.kind === 'correct' ? {} : { why: item.verdict.why }),
      }));
    // The label defaults to the row that was scored, not to a name of ours: a file whose label says
    // `gpt-3.5` while holding this repository's arm would pair two readings and misattribute one.
    const label = parsed.label
      ?? (parsed.reference === undefined ? NO_PREDICTION_SCORED : REFERENCE_NAME);
    mkdirSync(dirname(parsed.verdicts), { recursive: true });
    writeFileSync(parsed.verdicts, `${JSON.stringify({ label, pairs: wanted.length, verdicts }, null, 2)}\n`);
    log(`wrote ${parsed.verdicts} (${String(verdicts.length)} verdicts)`);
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

/** Whether one generated query answers the question its gold answers, and whether it was stopped. */
export async function scoreOne(
  engine: { run: (statement: string) => Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> },
  gold: Extract<Statement, { ok: true }>,
  query: string,
): Promise<{ verdict: Verdict; stopped: boolean }> {
  // The corpus's own convention, applied to the answer as it is applied to the gold. Every gold query
  // is written against `:` and declares no prefix, because the benchmark's executor declares it; a
  // generated query is written against the same ontology by a prompt that names the same prefix, and
  // 27 of the published answers state `:singer\#name` without declaring anything. Running those
  // verbatim fails them on a convention, and an instrument that normalises one side of a comparison
  // and not the other reports the difference between its own habits. `normaliseGold` is idempotent,
  // so an answer that declared a prefix of its own keeps exactly one.
  const answer = await runStatement(engine, normaliseGold(query));
  // A prediction this harness stopped for cost is not a wrong answer: nothing was learned about it.
  // A prediction that failed to run *is* one — the model's query is what would not execute.
  if (!answer.ok) {
    const stopped = answer.stopped === true;
    return { verdict: stopped ? { kind: 'unread', why: answer.why } : { kind: 'wrong', why: answer.why }, stopped };
  }
  if (sameResult(gold, answer)) return { verdict: { kind: 'correct' }, stopped: false };
  // The count is in the sentence because the two ways to be wrong need different mechanisms. An
  // answer that returned nothing is a query that matched nothing — a predicate the graph does not
  // hold, a filter whose literal is spelled differently — and a retry aimed at it has something to
  // retry; an answer that returned the wrong rows was understood and answered, and needs a better
  // plan rather than another attempt. Folding both into "differs" would have hidden that split.
  const why = answer.rows.length === 0 && gold.rows.length > 0
    ? `the answer returned no rows where the gold returned ${String(gold.rows.length)}`
    : `the answer differs from the human query: ${String(answer.rows.length)} rows against ${String(gold.rows.length)}`;
  return { verdict: { kind: 'wrong', why }, stopped: false };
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
  empties: readonly { readonly index: number }[],
  name: string,
  log: (line: string) => void,
): Tally
  & {
    name: string;
    unmatched: number;
    accuracy: number;
    accuracyPercent: number;
    correctOverEmpty: number;
    blankGolds: number;
    judgeable: { correct: number; scored: number; accuracyPercent: number };
  } {
  const tally = tallyOf(scored);
  log(formatTally(name, tally));
  // A blank answer equals a blank answer. On a corpus whose graphs are complete that is a rare
  // corner; on this archive it is 118 questions, and 40 of them sit on a file with no triples at
  // all. Printing the composition is what keeps the number comparable to the 8% the paper
  // reports — 111 of 1,030 is not the same claim as 111 of 1,030 where a third were blank.
  const blank = new Set(empties.map((item) => item.index));
  const correctOverEmpty = scored.filter((item) => item.verdict.kind === 'correct' && blank.has(item.pair.index)).length;
  if (correctOverEmpty > 0) {
    log(
      `  of those, ${String(correctOverEmpty)} answered a question whose gold returned no rows `
      + `(${String(blank.size)} of the ${String(scored.length)} scored have a blank gold)`,
    );
  }
  const accuracy = accuracyOf(tally);
  // The second denominator. It is printed whenever the first one contained a question no answer could
  // be judged on, because the difference between the two is the only place that fact is visible: a
  // row that quotes 60.93 and not 62.55 leaves a reader unable to tell a hard board from a board with
  // 118 questions that score an empty answer.
  const judgeableCorrect = tally.correct - correctOverEmpty;
  const judgeableScored = scored.length - blank.size;
  const judgeableAccuracy = judgeableScored === 0 ? 0 : judgeableCorrect / judgeableScored;
  if (blank.size > 0) {
    log(
      `  judgeable: ${String(judgeableCorrect)} of ${String(judgeableScored)} = `
      + `${(judgeableAccuracy * 100).toFixed(2)}% — excluding ${String(blank.size)} with a blank gold `
      + `(${String(correctOverEmpty)} of those were correct by returning nothing)`,
    );
  }
  return {
    ...tally,
    name,
    unmatched: asked - paired,
    accuracy,
    accuracyPercent: Math.round(accuracy * 10_000) / 100,
    correctOverEmpty,
    blankGolds: blank.size,
    judgeable: {
      correct: judgeableCorrect,
      scored: judgeableScored,
      accuracyPercent: Math.round(judgeableAccuracy * 10_000) / 100,
    },
  };
}

/**
 * The logger a terminal run uses: one line, one call, and exported so the entry path is a call a
 * test can make rather than a line only the process running the tool can reach.
 */
export function toConsole(line: string): void {
  console.log(line);
}

// A dispatch runs this file and a test imports it, and round 314 shipped a runner that did nothing
// when executed because only the second case had been implemented. The guard is the shared one.
runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2), toConsole));
