/**
 * The merge job's entry point: seven shard artifacts into one reading, or a refusal.
 *
 * The rules live in `shard.ts`; this file is the part that has to know where the files are and what
 * the corpus is. It is separate from the merge itself because the merge is a function of data and
 * this is a function of a directory — and because a CLI that is a function of a directory is a CLI
 * whose refusals can be tested by handing it a directory.
 *
 * `--psjs` and `--executable` pool the two measured columns from the subdirectories of per-graph
 * readings the measure jobs write, and `--psjs-out` / `--executable-out` put each pool in its own
 * file. All three columns share a corpus and a coordinate, and `requireAligned` refuses to write the
 * second or third unless they agree on both: a row whose EX came from one dispatch and whose PSJS
 * came from another is one column of one reading beside another column of a different one, which is
 * the error this repository has already paid for once.
 *
 * A shard that is missing, from another commit, or from a graph that was not dispatched is a
 * non-zero exit. The merge job runs under `if: always()`, so the failure it reports is the one that
 * matters: a run that lost a shard does not get a number, because the number would be higher.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCypherBench } from './cypherbench.js';
import { REAL_GRAPHS } from './real.js';
import { mergeExecutable, mergePsjs, mergeShards, requireAligned, ShardError } from './shard.js';
import type { ColumnShard, PooledColumn, PsjsShardReading, ShardReading } from './shard.js';
import { EXECUTABLE_OUTCOMES } from './executable.js';
import type { ExecutableSample } from './executable.js';
import { runIfEntry } from './entry.js';

export interface MergeArgs {
  readonly shards: string;
  readonly corpus: string;
  readonly out?: string;
  /** The directory of per-graph subgraph readings, when the dispatch produced them. */
  readonly psjs?: string;
  /** Where the pooled subgraph column is written, when the caller wants a file as well as a line. */
  readonly psjsOut?: string;
  /** The directory of per-graph executable readings, when the dispatch produced them. */
  readonly executable?: string;
  readonly executableOut?: string;
  readonly graphs: readonly string[];
}

export function parseMergeArgs(argv: readonly string[]): MergeArgs {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const shards = value('--shards');
  const corpus = value('--corpus');
  if (shards === undefined || corpus === undefined) throw new Error('--shards and --corpus are required');
  const graphs = (value('--graphs') ?? REAL_GRAPHS.join(',')).split(',').filter((graph) => graph !== '');
  return {
    shards,
    corpus,
    graphs,
    ...(value('--out') === undefined ? {} : { out: value('--out') as string }),
    ...(value('--psjs') === undefined ? {} : { psjs: value('--psjs') as string }),
    ...(value('--psjs-out') === undefined ? {} : { psjsOut: value('--psjs-out') as string }),
    ...(value('--executable') === undefined ? {} : { executable: value('--executable') as string }),
    ...(value('--executable-out') === undefined ? {} : { executableOut: value('--executable-out') as string }),
  };
}

export interface MergeDeps {
  readonly log?: (line: string) => void;
}

export function main(argv: readonly string[], deps: MergeDeps = {}): number {
  const args = parseMergeArgs(argv);
  const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
  const files = readdirSync(args.shards).filter((name) => name.endsWith('.json'));
  const readings = files.map((name) => JSON.parse(readFileSync(join(args.shards, name), 'utf8')) as ShardReading);
  const qids = corpus.cases.filter((item) => args.graphs.includes(item.graph)).map((item) => item.qid);
  const pooled = mergeShards(readings, { graphs: args.graphs, qids });

  const log = deps.log ?? ((line: string) => console.log(line));
  for (const row of pooled.graphs) {
    log(`${row.graph.padEnd(20)} ${String(row.correct).padStart(4)}/${String(row.total).padEnd(4)} ${(row.ex * 100).toFixed(2)}%`);
  }
  log(`pooled             ${String(pooled.correct).padStart(4)}/${String(pooled.total).padEnd(4)} ${(pooled.ex * 100).toFixed(2)}% EX`);
  log(`mean of rates      ${(pooled.meanOfGraphRates * 100).toFixed(2)}% (reported, not used: the graphs carry different question counts)`);
  log(`coordinate         commit ${String(pooled.commit).slice(0, 7)}, model ${pooled.model ?? 'n/a'}, arm ${pooled.arm ?? 'n/a'}, ${pooled.samples} samples`);

  if (args.out !== undefined) writeFileSync(args.out, `${JSON.stringify(pooled, null, 2)}\n`);

  // Each measured column is pooled here, beside the EX row it belongs to. The checks are the same
  // for both: the pool refuses an artifact that cannot be asked about every question, and
  // `requireAligned` refuses one that was read at another commit, arm or pass count. Writing the
  // second column's file is the only place that comparison can be made, because the artifacts are
  // separate files and nothing downstream compares them.
  for (const column of [
    { dir: args.psjs, out: args.psjsOut, metric: 'psjs' as const },
    { dir: args.executable, out: args.executableOut, metric: 'executable' as const },
  ]) {
    if (column.dir === undefined) continue;
    const value = poolColumn(column.dir, column.metric, args.graphs, qids, log);
    requireAligned(pooled, value);
    if (column.out !== undefined) writeFileSync(column.out, `${JSON.stringify(value, null, 2)}\n`);
  }
  return 0;
}

/** Read one directory of column artifacts and pool them against the same corpus. */
function poolColumn(
  dir: string,
  metric: 'psjs' | 'executable',
  graphs: readonly string[],
  qids: readonly string[],
  log: (line: string) => void,
): PooledColumn {
  if (!existsSync(dir)) throw new ShardError('no-shards', `no ${metric} readings at ${dir}: the column cannot be pooled from nothing`);
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
  const parsed: unknown[] = files.map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown);
  const expected = { graphs, qids };
  const pooled = metric === 'psjs'
    ? mergePsjs(parsed as PsjsShardReading[], expected)
    : mergeExecutable(parsed as ColumnShard<ExecutableSample>[], expected, EXECUTABLE_OUTCOMES);
  for (const row of pooled.graphs) {
    log(`${`${metric} ${row.graph}`.padEnd(20)} ${shown(metric, row.rate)} over ${String(row.total).padEnd(4)} questions`);
  }
  const census = Object.entries(pooled.census)
    .map(([name, count]) => `${String(count)} ${name}`)
    .join(', ');
  log(`${metric.toUpperCase().padEnd(19)}${(pooled.rate * pooled.total).toFixed(1)}/${String(pooled.total).padEnd(4)} ${shown(metric, pooled.rate)} ${metric} (${census})`);
  log(`mean of rates      ${shown(metric, pooled.meanOfGraphRates)} (reported, not used: the graphs carry different question counts)`);
  return pooled;
}

/** A column is shown in its own units: a Jaccard index to four places, a share as a percentage. */
function shown(metric: 'psjs' | 'executable', rate: number): string {
  return metric === 'psjs' ? rate.toFixed(4) : `${(rate * 100).toFixed(2)}%`;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
