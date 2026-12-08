/**
 * The merge job's entry point: seven shard artifacts into one reading, or a refusal.
 *
 * The rules live in `shard.ts`; this file is the part that has to know where the files are and what
 * the corpus is. It is separate from the merge itself because the merge is a function of data and
 * this is a function of a directory — and because a CLI that is a function of a directory is a CLI
 * whose refusals can be tested by handing it a directory.
 *
 * A shard that is missing, from another commit, or from a graph that was not dispatched is a
 * non-zero exit. The merge job runs under `if: always()`, so the failure it reports is the one that
 * matters: a run that lost a shard does not get a number, because the number would be higher.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCypherBench } from './cypherbench.js';
import { REAL_GRAPHS } from './real.js';
import { mergeShards } from './shard.js';
import type { ShardReading } from './shard.js';
import { runIfEntry } from './entry.js';

export interface MergeArgs {
  readonly shards: string;
  readonly corpus: string;
  readonly out?: string;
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
  return { shards, corpus, graphs, ...(value('--out') === undefined ? {} : { out: value('--out') as string }) };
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
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
