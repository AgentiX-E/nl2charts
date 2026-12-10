/**
 * executable — does the statement run at all?
 *
 * The third column of the CypherBench board, and the cheapest: ported from
 * `cypherbench/metrics/executable.py`, which runs the predicted query and returns 1.0 if the store
 * does not raise, 0.0 if it does. The port is deliberately literal, including the catch-all: the
 * reference returns 0.0 for *any* exception, a timeout and a lost connection included, so a
 * connection this runner cannot make is a zero here too rather than a re-run.
 *
 * It is not a duplicate of execution accuracy. EX cannot see a query that raises (it counts it as
 * wrong, which is true) and cannot see the difference between a query that raises and one that
 * returns the wrong rows (it counts both as wrong, which is exactly the distinction a reader needs
 * to decide whether the next round is a prompt problem or a dialect problem). This column is that
 * distinction, and the published row's `0.8739` is the number it is compared against.
 *
 * The statement measured is the *first pass's* — what the product would have answered with, recorded
 * by `eval/graph/real.ts` — not a minority attempt and not the gold query. Both this module and
 * `psjs.ts` read it through `statementOf`, so the two columns cannot disagree about which statement
 * represents a question.
 *
 * It costs no tokens and one execution per question: the store is already open in the job that took
 * the reading, and a statement that ran once runs again in milliseconds.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { casesForGraph, parseCypherBench, type CypherBenchCase } from './cypherbench.js';
import { runIfEntry } from './entry.js';
import type { Runner } from './fidelity.js';
import { statementOf, type ReadingLike } from './psjs.js';
import { openStore } from './store.js';

export const EXECUTABLE_OUTCOMES = ['ran', 'failed', 'absent'] as const;

/**
 * Why a question scored what it scored.
 *
 * `failed` and `absent` are both zeros and both stay in the denominator, because the published rate
 * divides by every question. They are separated because they call for different work: `failed` is a
 * statement the engine rejected, and `absent` is a pipeline that never wrote one.
 */
export type ExecutableOutcome = typeof EXECUTABLE_OUTCOMES[number];

export interface ExecutableScore {
  readonly value: number;
  readonly outcome: ExecutableOutcome;
}

export interface ExecutableSample {
  readonly qid: string;
  readonly executable: number;
  readonly outcome: ExecutableOutcome;
}

export interface ExecutableRates {
  readonly executable: number;
  readonly ran: number;
  readonly failed: number;
  readonly absent: number;
  readonly total: number;
}

/** Run one statement and say whether the store accepted it. Any refusal is a zero. */
export async function executableOf(statement: string, run: Runner): Promise<ExecutableScore> {
  try {
    await run(statement);
    return { value: 1, outcome: 'ran' };
  } catch {
    return { value: 0, outcome: 'failed' };
  }
}

/** The rate, computed so that no denominator can drift from the paper's. */
export function executableRates(samples: readonly ExecutableSample[]): ExecutableRates {
  const total = samples.length;
  const sum = samples.reduce((carried, sample) => carried + sample.executable, 0);
  return {
    executable: total === 0 ? 0 : sum / total,
    ran: samples.filter((sample) => sample.outcome === 'ran').length,
    failed: samples.filter((sample) => sample.outcome === 'failed').length,
    absent: samples.filter((sample) => sample.outcome === 'absent').length,
    total,
  };
}

export interface ExecutableReadingOptions {
  readonly graph: string;
  readonly corpus: readonly CypherBenchCase[];
  readonly reading: ReadingLike;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

export interface ExecutableReading {
  readonly graph: string;
  /** The coordinate of the reading this was computed from, so a pool can refuse to mix dispatches. */
  readonly commit?: string;
  readonly arm?: string;
  readonly passes?: number;
  readonly rates: ExecutableRates;
  readonly samples: readonly ExecutableSample[];
  /** Questions the artifact carries no statement for, so the column cannot be asked about them. */
  readonly missing: readonly string[];
}

/** Score one artifact question by question, against the statements it recorded. */
export async function executableOfReading(options: ExecutableReadingOptions): Promise<ExecutableReading> {
  const log = options.log ?? (() => undefined);
  const byQid = new Map((options.reading.details ?? []).map((detail) => [detail.qid, detail]));
  const samples: ExecutableSample[] = [];
  const missing: string[] = [];
  for (const bench of options.corpus) {
    const detail = byQid.get(bench.qid);
    const statement = detail === undefined ? undefined : statementOf(detail);
    if (statement === undefined) {
      // A refusal wrote no statement, so there is nothing the store could have been asked: a zero.
      // A *pass* with no statement is not a zero — it is an artifact that cannot be asked, and it is
      // reported as missing so the caller refuses the run instead of quietly shrinking it.
      if ((detail?.outcome ?? '') === 'rejected' || (detail?.outcome ?? '') === 'unexecutable') {
        samples.push({ qid: bench.qid, executable: 0, outcome: 'absent' });
      } else {
        missing.push(bench.qid);
      }
      continue;
    }
    const score = await executableOf(statement, options.run);
    samples.push({ qid: bench.qid, executable: score.value, outcome: score.outcome });
  }
  const rates = executableRates(samples);
  const coordinate = {
    ...(options.reading.commit === undefined || options.reading.commit === '' ? {} : { commit: options.reading.commit }),
    ...(options.reading.arm === undefined ? {} : { arm: options.reading.arm }),
    ...(options.reading.samples === undefined ? {} : { passes: options.reading.samples }),
  };
  log(`${options.graph}: executable ${(rates.executable * 100).toFixed(2)}% over ${rates.total} of ${options.corpus.length} questions`
    + ` (${rates.ran} ran, ${rates.failed} refused, ${rates.absent} unanswered)`);
  if (missing.length > 0) {
    log(`  ${missing.length} question(s) carry no statement at all — this artifact predates the field`);
  }
  return { graph: options.graph, ...coordinate, rates, samples, missing };
}

/* -------------------------------------------------------------------------------------------- */
/* CLI                                                                                           */
/* -------------------------------------------------------------------------------------------- */

function argument(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

/**
 * `executable --corpus test.json --reading real-nba.json --graph nba [--out executable-nba.json]`
 *
 * The store is chosen the way `psjs.ts` chooses it — `NEO4J_PASSWORD` for the leaderboard's engine,
 * `--kg` for the in-process one — through the same function, because a column measured on a store
 * the other column did not use would be a column about a different graph.
 */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const corpusPath = argument(argv, '--corpus');
  const readingPath = argument(argv, '--reading');
  const graph = argument(argv, '--graph');
  if (corpusPath === undefined || readingPath === undefined || graph === undefined) {
    log('usage: executable --corpus test.json --reading real-nba.json --graph nba [--kg nba_simplekg.json]');
    return 2;
  }
  const corpus = parseCypherBench(readFileSync(corpusPath, 'utf8'));
  const cases = casesForGraph(corpus, graph);
  if (cases.length === 0) {
    log(`not a released graph: ${graph}`);
    return 2;
  }
  const reading = JSON.parse(readFileSync(readingPath, 'utf8')) as ReadingLike;
  const store = await openStore(argv, env, log);
  if (store === undefined) return 2;
  try {
    const result = await executableOfReading({ graph, corpus: cases, reading, run: store.run, log });
    const out = argument(argv, '--out');
    if (out !== undefined) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    // A rate over a population smaller than the corpus is the failure this repository keeps finding,
    // so the exit code is about the denominator and not about the number.
    return result.missing.length === 0 ? 0 : 1;
  } finally {
    await store.close();
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
