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
 */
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
  | 'cross-commit'
  | 'coordinate';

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
  if (shards.length === 0) throw new ShardError('no-shards', 'no shards to merge');

  const wanted = new Set<string>(expected.graphs);
  const seenGraphs = new Map<string, ShardReading>();
  for (const shard of shards) {
    if (!wanted.has(shard.graph)) {
      throw new ShardError('unknown-graph', `shard ${shard.graph} is not one of the graphs dispatched (${list([...wanted])})`);
    }
    if (seenGraphs.has(shard.graph)) {
      throw new ShardError('duplicate-graph', `graph ${shard.graph} was measured twice`);
    }
    seenGraphs.set(shard.graph, shard);
  }
  const missing = [...wanted].filter((graph) => !seenGraphs.has(graph));
  if (missing.length > 0) {
    // The failure this exists for: the weakest graph's shard is the one that fails, and scoring
    // the rest reports a higher number than the run would have earned.
    throw new ShardError('missing-graph', `no shard for ${list(missing)}; the overall rate is refused rather than pooled from ${shards.length} of ${wanted.size}`);
  }

  const correctByQid = new Map<string, boolean>();
  for (const shard of shards) {
    for (const item of shard.cases) {
      if (correctByQid.has(item.qid)) {
        throw new ShardError('duplicate-qid', `question ${item.qid} appears in more than one shard`);
      }
      correctByQid.set(item.qid, item.correct);
    }
  }

  const wantedQids = new Set(expected.qids);
  const absent = expected.qids.filter((qid) => !correctByQid.has(qid));
  if (absent.length > 0) {
    throw new ShardError('missing-qid', `the shards do not answer ${absent.length} question(s) of the corpus: ${list(absent)}`);
  }
  const invented = [...correctByQid.keys()].filter((qid) => !wantedQids.has(qid));
  if (invented.length > 0) {
    throw new ShardError('unknown-qid', `the shards answer ${invented.length} question(s) the corpus does not have: ${list(invented)}`);
  }

  const commits = new Set(shards.map((shard) => shard.commit));
  if (commits.has(undefined) || commits.has('')) {
    const anonymous = shards.filter((shard) => shard.commit === undefined || shard.commit === '');
    throw new ShardError('missing-commit', `shard(s) ${list(anonymous.map((shard) => shard.graph))} name no commit, so the merged reading could not be re-found`);
  }
  if (commits.size !== 1) {
    const pairs = shards.map((shard) => `${shard.graph} at ${short(shard.commit as string)}`);
    throw new ShardError('cross-commit', `the shards were read on different commits: ${list(pairs)}`);
  }
  for (const axis of ['model', 'samples', 'arm'] as const) {
    const values = new Set(shards.map((shard) => shard[axis]));
    if (values.size !== 1) {
      const pairs = shards.map((shard) => `${shard.graph}=${String(shard[axis])}`);
      throw new ShardError('coordinate', `the shards disagree on ${axis}: ${list(pairs)}`);
    }
  }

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
