/**
 * Seven shards into one number.
 *
 * The released corpus covers seven graphs, and each is loaded into its own Neo4j on its own
 * runner, so the overall reading is assembled from seven artifacts. That assembly is the one place
 * where a *higher* number can come out of a *worse* run: the weakest graph is also the one whose
 * shard is most likely to fail, and a merge that simply added up what arrived would report the
 * improvement as a result.
 *
 * Four guards, one per way a merge has been or would be wrong:
 *
 * - **every expected graph, exactly once** — a missing shard is a refusal, not a smaller pool;
 * - **each question once** — a qid in two shards means the two shards are not a partition;
 * - **the union is the corpus** — both directions, so neither a dropped nor an invented question
 *   can change the denominator;
 * - **one coordinate** — commit, model, samples and arm must be identical, because a number
 *   assembled from two commits was measured on neither.
 *
 * The pooled rate is `Σcorrect / Σquestions`. The mean of the seven per-graph rates is computed
 * too, and reported beside it, for one reason: the two differ whenever the graphs carry different
 * question counts (189 to 401 in the released set), and a reader who expects them to agree is
 * looking at the wrong statistic.
 *
 * ## The second column is pooled here too
 *
 * `mergePsjs` assembles the subgraph column `eval/graph/psjs.ts` measures per graph. The four guards
 * are the same four, and they are the same code: two merges that each re-spelled "every graph once,
 * every question once" would be two chances to spell it wrong, and the second spelling would only be
 * discovered by a pool that reported a rate over questions the other column never scored. What it
 * adds is one guard of its own — an artifact that could not score every question it claims is
 * refused, because the questions it dropped leave the denominator and the two columns would then be
 * rates over two different sets of questions wearing the same label.
 */
import { PSJS_OUTCOMES } from './psjs.js';
import type { PsjsSample } from './psjs.js';

/** One question's outcome on the real graph, as the shard measured it. */
export interface ShardCase {
  readonly qid: string;
  readonly correct: boolean;
}

/** One graph's artifact: what it measured, on what code, with what model. */
export interface ShardReading {
  readonly graph: string;
  /** The commit the shard ran on. Required in practice: a merge names one. */
  readonly commit?: string;
  readonly model?: string;
  readonly arm?: string;
  readonly samples: number;
  readonly cases: readonly ShardCase[];
}

/** One row of the pooled reading, kept per graph so a weak graph cannot hide in the mean. */
export interface PooledGraph {
  readonly graph: string;
  readonly correct: number;
  readonly total: number;
  readonly ex: number;
}

export interface PooledReading {
  readonly graphs: readonly PooledGraph[];
  readonly correct: number;
  readonly total: number;
  /** `Σcorrect / Σtotal`. The only overall number this module reports. */
  readonly ex: number;
  /** The mean of the per-graph rates — reported to be *distinguished* from `ex`, not to be used. */
  readonly meanOfGraphRates: number;
  readonly commit: string;
  readonly model?: string;
  readonly arm?: string;
  readonly samples: number;
}

/** One graph's subgraph-column artifact, as `eval/graph/psjs.ts` wrote it. */
export type PsjsShardReading = ColumnShard<PsjsSample>;

/** One graph's executable-column artifact, as `eval/graph/executable.ts` wrote it. */
export type ExecutableShardReading<S extends ColumnSample = ColumnSample & { readonly executable: number }> = ColumnShard<S>;

/** Which guard refused. Named so a test can pin the reason rather than the prose. */
export type ShardGuard =
  | 'no-shards'
  | 'unknown-graph'
  | 'duplicate-graph'
  | 'missing-graph'
  | 'duplicate-qid'
  | 'missing-qid'
  | 'unknown-qid'
  | 'missing-commit'
  /**
   * A paired test whose two sides are not the same questions, or are not the same schedule.
   *
   * Separate from `missing-qid` because the two are refusals about different things: that one is
   * about a merge that lost a question, this one is about a comparison that would be between two
   * samples rather than one. The arithmetic downstream is a count of flips, and a flip needs both
   * sides to have answered the same question.
   */
  | 'pair-denominator'
  | 'cross-commit'
  | 'coordinate'
  | 'missing-statement'
  | 'outcome';

export class ShardError extends Error {
  readonly guard: ShardGuard;

  constructor(guard: ShardGuard, message: string) {
    super(message);
    this.name = 'ShardError';
    this.guard = guard;
  }
}

function short(commit: string): string {
  return commit.slice(0, 7);
}

function list(values: readonly string[], limit = 5): string {
  const head = values.slice(0, limit).join(', ');
  return values.length > limit ? `${head}, … (${values.length} total)` : head;
}

/**
 * Merge the shards of one dispatched run.
 *
 * `expected` is the corpus, not a count: the qids are what the denominator is made of, so the
 * caller passes the set it dispatched and this refuses anything that is not exactly that set.
 */
export function mergeShards(
  shards: readonly ShardReading[],
  expected: { readonly graphs: readonly string[]; readonly qids: readonly string[] },
): PooledReading {
  const seenGraphs = indexByGraph(shards, expected.graphs);
  requirePartition(shards.flatMap((shard) => shard.cases.map((item) => item.qid)), expected.qids);
  requireOneCommit(shards);
  for (const axis of ['model', 'samples', 'arm'] as const) requireSame(shards, axis);

  const graphs: PooledGraph[] = expected.graphs.map((graph) => {
    const cases = (seenGraphs.get(graph) as ShardReading).cases;
    const right = cases.filter((item) => item.correct).length;
    return { graph, correct: right, total: cases.length, ex: cases.length === 0 ? 0 : right / cases.length };
  });
  const correct = graphs.reduce((sum, row) => sum + row.correct, 0);
  const total = graphs.reduce((sum, row) => sum + row.total, 0);
  if (total === 0) throw new ShardError('no-shards', 'the shards answer no questions');

  const first = shards[0] as ShardReading;
  return {
    graphs,
    correct,
    total,
    ex: correct / total,
    meanOfGraphRates: graphs.reduce((sum, row) => sum + row.ex, 0) / graphs.length,
    commit: first.commit as string,
    ...(first.model === undefined ? {} : { model: first.model }),
    ...(first.arm === undefined ? {} : { arm: first.arm }),
    samples: first.samples,
  };
}

/* -------------------------------------------------------------------------------------------- */
/* The four guards, once                                                                            */
/* -------------------------------------------------------------------------------------------- */

/** Every expected graph, exactly once — or a refusal naming what is missing. */
function indexByGraph<T extends { readonly graph: string }>(
  shards: readonly T[],
  expectedGraphs: readonly string[],
): Map<string, T> {
  if (shards.length === 0) throw new ShardError('no-shards', 'no shards to merge');
  const wanted = new Set<string>(expectedGraphs);
  const seen = new Map<string, T>();
  for (const shard of shards) {
    if (!wanted.has(shard.graph)) {
      throw new ShardError('unknown-graph', `shard ${shard.graph} is not one of the graphs dispatched (${list([...wanted])})`);
    }
    if (seen.has(shard.graph)) {
      throw new ShardError('duplicate-graph', `graph ${shard.graph} was measured twice`);
    }
    seen.set(shard.graph, shard);
  }
  const missing = [...wanted].filter((graph) => !seen.has(graph));
  if (missing.length > 0) {
    // The failure this exists for: the weakest graph's shard is the one that fails, and scoring
    // the rest reports a higher number than the run would have earned.
    throw new ShardError('missing-graph', `no shard for ${list(missing)}; the overall rate is refused rather than pooled from ${shards.length} of ${wanted.size}`);
  }
  return seen;
}

/** Each question once, and the union is the corpus in both directions. */
function requirePartition(qids: readonly string[], expectedQids: readonly string[]): void {
  const seen = new Set<string>();
  for (const qid of qids) {
    if (seen.has(qid)) throw new ShardError('duplicate-qid', `question ${qid} appears in more than one shard`);
    seen.add(qid);
  }
  const absent = expectedQids.filter((qid) => !seen.has(qid));
  if (absent.length > 0) {
    throw new ShardError('missing-qid', `the shards do not answer ${absent.length} question(s) of the corpus: ${list(absent)}`);
  }
  const wanted = new Set(expectedQids);
  const invented = [...seen].filter((qid) => !wanted.has(qid));
  if (invented.length > 0) {
    throw new ShardError('unknown-qid', `the shards answer ${invented.length} question(s) the corpus does not have: ${list(invented)}`);
  }
}

/** One commit, named by every shard. A number assembled from two commits was measured on neither. */
function requireOneCommit(shards: readonly { readonly graph: string; readonly commit?: string }[]): string {
  const anonymous = shards.filter((shard) => shard.commit === undefined || shard.commit === '');
  if (anonymous.length > 0) {
    throw new ShardError('missing-commit', `shard(s) ${list(anonymous.map((shard) => shard.graph))} name no commit, so the merged reading could not be re-found`);
  }
  const commits = new Set(shards.map((shard) => shard.commit as string));
  if (commits.size !== 1) {
    const pairs = shards.map((shard) => `${shard.graph} at ${short(shard.commit as string)}`);
    throw new ShardError('cross-commit', `the shards were read on different commits: ${list(pairs)}`);
  }
  return shards[0]?.commit as string;
}

/** One value on one axis. Two arms in one pool is a pool of neither. */
function requireSame<S extends { readonly graph: string }>(shards: readonly S[], axis: keyof S): void {
  const values = new Set(shards.map((shard) => shard[axis]));
  if (values.size !== 1) {
    const pairs = shards.map((shard) => `${shard.graph}=${String(shard[axis])}`);
    throw new ShardError('coordinate', `the shards disagree on ${String(axis)}: ${list(pairs)}`);
  }
}

/* -------------------------------------------------------------------------------------------- */
/* The measured columns: PSJS, executable                                                          */
/* -------------------------------------------------------------------------------------------- */

/** One question's score in a column, and why it scored that. */
export interface ColumnSample {
  readonly qid: string;
  readonly outcome: string;
}

/** One graph's column artifact: a score per question, at a coordinate. */
export interface ColumnShard<S extends ColumnSample> {
  readonly graph: string;
  readonly commit?: string;
  readonly arm?: string;
  /** The passes the reading it was computed from was taken with. */
  readonly passes?: number;
  readonly samples: readonly S[];
  /**
   * Questions the artifact carries no statement for, so the column could not be asked about them.
   * Non-empty means `samples` is shorter than the corpus, and a rate over the rest is a rate over a
   * smaller population than the EX column beside it.
   */
  readonly missing: readonly string[];
}

/** One graph's row of a pooled column. */
export interface PooledColumnGraph {
  readonly graph: string;
  readonly rate: number;
  readonly total: number;
}

export interface PooledColumn {
  /** Which column this is, so the file says what it holds and cannot be slotted into another. */
  readonly metric: string;
  readonly graphs: readonly PooledColumnGraph[];
  /** `Σscore / Σtotal` over every question, never a mean of seven graph means. */
  readonly rate: number;
  readonly total: number;
  readonly meanOfGraphRates: number;
  /** How the questions were answered, in the column\'s own vocabulary; it sums to `total`. */
  readonly census: Readonly<Record<string, number>>;
  readonly commit: string;
  readonly arm?: string;
  readonly passes?: number;
}

/**
 * Pool one measured column: `Σscore / Σquestions` over the questions the EX column pools.
 *
 * PSJS and `executable` are both per-question scores in `[0, 1]`, so both pool the same way, and the
 * arithmetic is written once because a second copy is a second chance to divide by the wrong number.
 * The mean of the seven per-graph rates is computed too and reported beside it for the reason the EX
 * pool reports it: the graphs carry 189 to 401 questions each, so the two statistics differ by
 * exactly the amount the graphs differ in size, and a reader who expects them to agree is looking at
 * the wrong statistic.
 *
 * A question the artifact could not be asked about is refused rather than skipped: the module that
 * measured it drops it from `samples`, so pooling what is left would divide by a smaller denominator
 * than the EX column beside it, and the two numbers would be rates over two different sets of
 * questions under one label. That is the whole reason this does not simply call `mergeShards`.
 */
export function mergeColumn<S extends ColumnSample>(
  metric: string,
  vocabulary: readonly string[],
  readings: readonly ColumnShard<S>[],
  expected: { readonly graphs: readonly string[]; readonly qids: readonly string[] },
  score: (sample: S) => number,
): PooledColumn {
  const seen = indexByGraph(readings, expected.graphs);
  const unscored = readings.filter((reading) => reading.missing.length > 0);
  if (unscored.length > 0) {
    const short = unscored.map((reading) => `${reading.graph} (${String(reading.missing.length)})`);
    throw new ShardError('missing-statement', `the ${metric} column cannot be pooled: ${list(short)} question(s) carry no statement, so the rate would be over fewer questions than the EX column beside it`);
  }
  requirePartition(readings.flatMap((reading) => reading.samples.map((sample) => sample.qid)), expected.qids);
  requireOneCommit(readings);
  for (const axis of ['arm', 'passes'] as const) requireSame(readings, axis);

  // Counted in a map and projected onto the vocabulary afterwards, so that a census always has one
  // key per outcome the column defines — including the ones that never occurred, which a reader
  // needs in order to see that they never occurred.
  const counts = new Map<string, number>();
  for (const reading of readings) {
    for (const sample of reading.samples) {
      if (!vocabulary.includes(sample.outcome)) {
        // Reachable from an artifact on disk: the types say three outcomes, the file may say four.
        // A census that silently drops what it does not recognise is how a rate on 270 becomes a
        // rate on 269 without anyone noticing.
        throw new ShardError('outcome', `${metric} sample ${sample.qid} names outcome ${JSON.stringify(sample.outcome)}, which this column does not define`);
      }
      counts.set(sample.outcome, (counts.get(sample.outcome) ?? 0) + 1);
    }
  }
  const census: Record<string, number> = Object.fromEntries(
    vocabulary.map((outcome) => [outcome, counts.get(outcome) ?? 0]),
  );
  const total = readings.reduce((sum, reading) => sum + reading.samples.length, 0);
  if (total === 0) throw new ShardError('no-shards', 'the readings answer no questions');

  const graphs: PooledColumnGraph[] = expected.graphs.map((graph) => {
    const samples = (seen.get(graph) as ColumnShard<S>).samples;
    const sum = samples.reduce((carried, sample) => carried + score(sample), 0);
    // A graph the release carries no questions for is a zero rather than a NaN, the same way the EX
    // column treats it: `0/0` prints as `NaN`, and a board with a `NaN` on it is a board nobody reads.
    return { graph, rate: samples.length === 0 ? 0 : sum / samples.length, total: samples.length };
  });

  const first = readings[0] as ColumnShard<S>;
  return {
    metric,
    graphs,
    rate: graphs.reduce((sum, row) => sum + row.rate * row.total, 0) / total,
    total,
    meanOfGraphRates: graphs.reduce((sum, row) => sum + row.rate, 0) / graphs.length,
    census,
    commit: first.commit as string,
    ...(first.arm === undefined ? {} : { arm: first.arm }),
    ...(first.passes === undefined ? {} : { passes: first.passes }),
  };
}

/** The subgraph column, pooled. */
export function mergePsjs(
  readings: readonly ColumnShard<PsjsSample>[],
  expected: { readonly graphs: readonly string[]; readonly qids: readonly string[] },
): PooledColumn {
  return mergeColumn('psjs', PSJS_OUTCOMES, readings, expected, (sample) => sample.psjs);
}

/** The executable column, pooled: the share of questions whose statement the store accepted. */
export function mergeExecutable<S extends ColumnSample & { readonly executable: number }>(
  readings: readonly ColumnShard<S>[],
  expected: { readonly graphs: readonly string[]; readonly qids: readonly string[] },
  vocabulary: readonly string[],
): PooledColumn {
  return mergeColumn('executable', vocabulary, readings, expected, (sample) => sample.executable);
}

/**
 * The two columns have to be one reading.
 *
 * The board prints EX and PSJS on the same row, and a row whose columns came from two dispatches is
 * the failure this repository has already paid for once (a 600-question subset beside a 1,532-question
 * split). The check is cheap because both pools carry the same coordinate, and it is exact because
 * the question count is what the two rates are over: a pool of 2,348 questions beside a pool of
 * 2,270 is two rates over two populations, however identical their commit says they are.
 */
export function requireAligned(ex: PooledReading, psjs: PooledColumn): void {
  if (ex.commit !== psjs.commit) {
    throw new ShardError('cross-commit', `the columns were read at different commits: EX at ${short(ex.commit)}, PSJS at ${short(psjs.commit)}`);
  }
  if (ex.total !== psjs.total) {
    throw new ShardError('coordinate', `the columns answer different numbers of questions: EX ${String(ex.total)}, PSJS ${String(psjs.total)}`);
  }
  if (ex.arm !== psjs.arm) {
    throw new ShardError('coordinate', `the columns name different arms: EX ${String(ex.arm)}, PSJS ${String(psjs.arm)}`);
  }
  if (ex.samples !== psjs.passes) {
    throw new ShardError('coordinate', `the columns were read with different numbers of passes: EX ${String(ex.samples)}, PSJS ${String(psjs.passes)}`);
  }
}


/** What a paired comparison found: the questions that flipped, and the ones it was taken over. */
export interface PairedCount {
  readonly won: number;
  readonly lost: number;
  readonly total: number;
}

/** One side of a paired comparison, as a question's outcome by id. */
function outcomesOf(shards: readonly ShardReading[], side: string): Map<string, boolean> {
  const outcomes = new Map<string, boolean>();
  for (const reading of shards) {
    // A file the directory holds that is not a shard — a pooled reading, a summary — is refused with
    // its name rather than thrown on as `undefined is not iterable`. The two callers are a directory
    // listing and a glob, so "what is in here" is a question this side has to answer.
    if (!Array.isArray(reading.cases)) {
      throw new ShardError(
        'no-shards',
        `${reading.graph ?? 'a file'} on the ${side} side carries no cases: a paired test needs the `
        + 'per-question outcomes, and a pooled reading is a sum of them rather than a stand-in',
      );
    }
    for (const entry of reading.cases) {
      if (outcomes.has(entry.qid)) {
        throw new ShardError(
          'duplicate-qid',
          `${entry.qid} is scored twice on the ${side} side: a question counted twice is not a partition, `
          + 'and the flip count would count it twice too',
        );
      }
      outcomes.set(entry.qid, entry.correct);
    }
  }
  return outcomes;
}

/**
 * One dispatch against another, question by question.
 *
 * A promotion is decided by a paired test, and the number that decides it is not the difference of two
 * rates but the count of questions that flipped: 68 won and 29 lost is p = 9.3e-05 on 2,348 questions,
 * while the same 1.66pp read as two independent samples is 1.4 standard errors. Both are true, and
 * they answer different questions — this one answers "did the change do anything", which is the one a
 * gate needs.
 *
 * Three refusals, each a way the count would be about something else:
 *
 * - **the two sides answer the same questions.** A qid on one side and not the other means the two
 *   runs are two samples, and a paired test between two samples is a test of the sampling.
 * - **no question is scored twice on either side.** `mergeShards` already refuses this within a
 *   dispatch; the same qid arriving from two directories would make one question two flips.
 * - **one pass count.** A three-pass run against a one-pass run is paired by question and measures
 *   the schedule at least as much as the arm, so it is refused rather than reported with a footnote.
 *   The commits and the arms are *expected* to differ — that is what is being compared.
 */
export function pairReadings(
  candidate: readonly ShardReading[],
  incumbent: readonly ShardReading[],
): PairedCount {
  const after = outcomesOf(candidate, 'candidate');
  const before = outcomesOf(incumbent, 'incumbent');
  const passes = new Set([...candidate, ...incumbent].map((reading) => reading.samples));
  if (passes.size > 1) {
    throw new ShardError(
      'pair-denominator',
      `a paired comparison needs one pass count, and this pair was read at `
      + `${[...passes].sort((a, b) => a - b).join(' and ')} passes: that is a test of the schedule, not of the arm`,
    );
  }
  if (after.size !== before.size) {
    throw new ShardError(
      'pair-denominator',
      `${after.size} questions on the candidate side against ${before.size} on the incumbent: `
      + 'a paired test between two question sets is a test of the sets',
    );
  }
  let won = 0;
  let lost = 0;
  for (const [qid, correct] of after) {
    const was = before.get(qid);
    if (was === undefined) {
      throw new ShardError(
        'pair-denominator',
        `${qid} is on the candidate side and not on the incumbent's: the two runs are not the same corpus`,
      );
    }
    if (correct && !was) won += 1;
    if (!correct && was) lost += 1;
  }
  return { won, lost, total: after.size };
}
