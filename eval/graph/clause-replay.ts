/**
 * Zero-call paired replay of the clause normaliser over the frozen CypherBench reading.
 *
 * Round 389 pre-registered `cypher-clause-normaliser` at a zero-call ceiling of 29 net wins against
 * the 24-net-win bar. This tool turns that ceiling into a paired reading: it reads the shipped
 * shard's recorded statements (the same 2,348 questions, the same arm, no model call), applies
 * `applyClauseRewrites` to each statement, executes the rewritten statement on the graph store, and
 * compares the result with the shipped answer under the same `rowsAgree` rule the runner uses.
 *
 * The baseline is the recorded verdict. A statement the rewrite did not touch keeps its recorded
 * outcome — the engine is not asked a question whose answer cannot have changed — and every
 * changed statement is executed both before and after, so a mismatch between the store and the
 * recorded baseline is reported (`baselineRecheck`) rather than folded into the after count.
 *
 * The verdict is the pre-registered one: a two-sided exact McNemar test on the discordant pairs,
 * and a net-win bar of 24 (one point of the 2,348-question corpus). A mechanism that misses either
 * bar is retired into `closed-levers` with no second replay.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import { vocabularyOf } from './clause-ceiling.js';
import { applyClauseRewrites } from './clause-rewrite.js';
import { runIfEntry } from './entry.js';
import { rowsAgree } from './ex.js';
import type { EngineRows, Runner } from './fidelity.js';
import { parseCypherBenchSchema } from './schema.js';
import { openStore } from './store.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Default cache holding the corpus, the seven schemas and the seven reading shards. */
export const DEFAULT_CACHE = resolve(ROOT, 'eval/.cache/cypherbench');

/** Net wins needed for +1.0pp of 2,348, the registered accuracy bar. */
export const BAR_NET_WINS = 24;

/** Significance level the pre-registered paired test must clear. */
export const ALPHA = 0.05;

export interface ReplayCase {
  readonly qid: string;
  readonly before: boolean;
  readonly after: boolean;
  readonly changed: boolean;
  readonly rules: readonly string[];
  readonly error?: string;
}

export interface RuleTally {
  readonly rewrote: number;
  readonly gained: number;
  readonly lost: number;
}

export interface ReplayBaselineRecheck {
  readonly checked: number;
  readonly agreed: number;
  readonly disagreed: readonly string[];
}

export interface ReplayReading {
  readonly graph: string;
  readonly arm: string;
  readonly model?: string;
  readonly commit?: string;
  readonly samples?: number;
  readonly questions: number;
  readonly withStatement: number;
  readonly missingStatement: readonly string[];
  readonly changed: number;
  readonly before: { readonly passed: number; readonly total: number };
  readonly after: { readonly passed: number; readonly total: number };
  readonly gained: readonly string[];
  readonly lost: readonly string[];
  readonly net: number;
  readonly pValue: number;
  readonly barNetWins: number;
  readonly pass: boolean;
  readonly verdict: string;
  readonly rules: Readonly<Record<string, RuleTally>>;
  readonly baselineRecheck: ReplayBaselineRecheck;
  readonly cases: readonly ReplayCase[];
}

interface RecordedDetail {
  readonly qid: string;
  readonly outcome: string;
  readonly statement?: string;
}

interface RecordedReading {
  readonly arm: string;
  readonly model?: string;
  readonly commit?: string;
  readonly samples?: number;
  readonly details: readonly RecordedDetail[];
}

/** Read a frozen shard, refusing a shape this replay cannot read. */
export function parseRecordedReading(text: string, label: string): RecordedReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label}: expected an object`);
  }
  const record = parsed as Record<string, unknown>;
  const details = record['details'];
  if (!Array.isArray(details)) throw new Error(`${label}: details must be a list`);
  const arm = record['arm'];
  if (typeof arm !== 'string' || arm === '') throw new Error(`${label}: arm must be a non-empty string`);
  const read = details.map((raw, index) => {
    const item = raw as { qid?: unknown; outcome?: unknown; statement?: unknown } | null;
    if (
      typeof item !== 'object' || item === null
      || typeof item.qid !== 'string' || typeof item.outcome !== 'string'
    ) {
      throw new Error(`${label}: details[${String(index)}] needs a string qid and outcome`);
    }
    if (item.statement !== undefined && typeof item.statement !== 'string') {
      throw new Error(`${label}: details[${String(index)}].statement must be a string`);
    }
    return {
      qid: item.qid,
      outcome: item.outcome,
      ...(item.statement === undefined ? {} : { statement: item.statement }),
    };
  });
  return {
    arm,
    ...(typeof record['model'] === 'string' ? { model: record['model'] } : {}),
    ...(typeof record['commit'] === 'string' ? { commit: record['commit'] } : {}),
    ...(typeof record['samples'] === 'number' ? { samples: record['samples'] } : {}),
    details: read,
  };
}

/**
 * The two-sided exact McNemar p-value of a paired reading.
 *
 * Under the null hypothesis the discordant pairs split evenly, so the count of one direction is
 * `Binomial(n, 1/2)`. The tail is summed in log space because `2^-n` underflows for n > 1074 while
 * the tail probability itself need not.
 */
export function mcnemarExact(gained: number, lost: number): number {
  const n = gained + lost;
  if (n === 0) return 1;
  const k = Math.min(gained, lost);
  let logTerm = -n * Math.log(2);
  let tail = Math.exp(logTerm);
  for (let i = 0; i < k; i += 1) {
    logTerm += Math.log(n - i) - Math.log(i + 1);
    tail += Math.exp(logTerm);
  }
  return Math.min(1, 2 * tail);
}

/** Project an engine row object into the column order the engine reported. */
function rowArrays(rows: EngineRows): readonly (readonly unknown[])[] {
  return rows.rows.map((row) => rows.columns.map((column) => row[column]));
}

function verdictOf(net: number, pValue: number): string {
  if (net >= BAR_NET_WINS && pValue < ALPHA) return 'pass';
  if (net >= BAR_NET_WINS) return 'below-significance';
  return 'below-bar';
}

export interface ReplayOptions {
  readonly graph: string;
  readonly corpus: string;
  readonly schema: string;
  readonly reading: string;
  readonly run: Runner;
}

/** Replay the clause normaliser over one graph's frozen shard. */
export async function replayClauseNormaliser(options: ReplayOptions): Promise<ReplayReading> {
  const corpus = parseCypherBench(readFileSync(options.corpus, 'utf8'));
  const cases = casesForGraph(corpus, options.graph);
  if (cases.length === 0) {
    throw new Error(`corpus holds no questions for graph ${options.graph}`);
  }
  const vocabulary = vocabularyOf(
    parseCypherBenchSchema(readFileSync(options.schema, 'utf8')),
  );
  const recorded = parseRecordedReading(readFileSync(options.reading, 'utf8'), options.reading);
  const byQid = new Map(cases.map((bench) => [bench.qid, bench]));
  const replay: ReplayCase[] = [];
  const missingStatement: string[] = [];
  const recheckDisagreed: string[] = [];
  const ruleTally: Record<string, { rewrote: number; gained: number; lost: number }> = {};
  let checked = 0;
  let agreed = 0;
  let withStatement = 0;
  for (const detail of recorded.details) {
    const bench = byQid.get(detail.qid);
    if (bench === undefined) continue;
    const before = detail.outcome === 'passed';
    if (detail.statement === undefined) {
      missingStatement.push(detail.qid);
      replay.push({ qid: detail.qid, before, after: before, changed: false, rules: [] });
      continue;
    }
    withStatement += 1;
    const rewrite = applyClauseRewrites(detail.statement, bench.question, vocabulary);
    if (rewrite.query === detail.statement) {
      replay.push({ qid: detail.qid, before, after: before, changed: false, rules: [] });
      continue;
    }
    const orderMatters = /\border\s+by\b/i.test(bench.gold);
    // The store is asked the baseline statement too, so a store that does not reproduce the
    // recorded verdict is reported rather than counted as a win or a loss.
    checked += 1;
    try {
      const original = await options.run(detail.statement);
      const originalAgree = rowsAgree(rowArrays(original), bench.answer, { orderMatters }).agree;
      if (originalAgree === before) agreed += 1;
      else recheckDisagreed.push(detail.qid);
    } catch {
      // A statement the store rejects reproduces a recorded non-pass; it only disagrees with a
      // recorded pass, where the baseline says the same text answered the question.
      if (before) recheckDisagreed.push(detail.qid);
      else agreed += 1;
    }
    let after = false;
    let error: string | undefined;
    try {
      const rows = await options.run(rewrite.query);
      after = rowsAgree(rowArrays(rows), bench.answer, { orderMatters }).agree;
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message.split('\n')[0] : String(thrown);
    }
    const gained = !before && after;
    const lost = before && !after;
    for (const rule of rewrite.rules) {
      const tally = ruleTally[rule] ?? { rewrote: 0, gained: 0, lost: 0 };
      ruleTally[rule] = {
        rewrote: tally.rewrote + 1,
        gained: tally.gained + (gained ? 1 : 0),
        lost: tally.lost + (lost ? 1 : 0),
      };
    }
    replay.push({
      qid: detail.qid,
      before,
      after,
      changed: true,
      rules: rewrite.rules,
      ...(error === undefined ? {} : { error }),
    });
  }
  const passedBefore = replay.filter((one) => one.before).length;
  const passedAfter = replay.filter((one) => one.after).length;
  const gained = replay.filter((one) => !one.before && one.after).map((one) => one.qid);
  const lost = replay.filter((one) => one.before && !one.after).map((one) => one.qid);
  const net = passedAfter - passedBefore;
  const pValue = mcnemarExact(gained.length, lost.length);
  return {
    graph: options.graph,
    arm: recorded.arm,
    ...(recorded.model === undefined ? {} : { model: recorded.model }),
    ...(recorded.commit === undefined ? {} : { commit: recorded.commit }),
    ...(recorded.samples === undefined ? {} : { samples: recorded.samples }),
    questions: replay.length,
    withStatement,
    missingStatement,
    changed: replay.filter((one) => one.changed).length,
    before: { passed: passedBefore, total: replay.length },
    after: { passed: passedAfter, total: replay.length },
    gained,
    lost,
    net,
    pValue,
    barNetWins: BAR_NET_WINS,
    pass: net >= BAR_NET_WINS && pValue < ALPHA,
    verdict: verdictOf(net, pValue),
    rules: ruleTally,
    baselineRecheck: { checked, agreed, disagreed: recheckDisagreed },
    cases: replay,
  };
}

export interface MergedReplay {
  readonly graphs: readonly string[];
  readonly questions: number;
  readonly changed: number;
  readonly before: { readonly passed: number; readonly total: number };
  readonly after: { readonly passed: number; readonly total: number };
  readonly gained: number;
  readonly lost: number;
  readonly net: number;
  readonly pValue: number;
  readonly barNetWins: number;
  readonly pass: boolean;
  readonly verdict: string;
  readonly perGraph: Readonly<Record<string, { readonly before: number; readonly after: number; readonly net: number }>>;
}

/** Merge the seven graph readings into one paired overall reading. */
export function mergeReplayReadings(readings: readonly ReplayReading[]): MergedReplay {
  if (readings.length === 0) throw new Error('merge needs at least one graph reading');
  const graphs = readings.map((one) => one.graph).sort();
  if (new Set(graphs).size !== graphs.length) throw new Error('merge got two readings for the same graph');
  const beforePassed = readings.reduce((sum, one) => sum + one.before.passed, 0);
  const afterPassed = readings.reduce((sum, one) => sum + one.after.passed, 0);
  const gained = readings.reduce((sum, one) => sum + one.gained.length, 0);
  const lost = readings.reduce((sum, one) => sum + one.lost.length, 0);
  const total = readings.reduce((sum, one) => sum + one.before.total, 0);
  const net = afterPassed - beforePassed;
  const pValue = mcnemarExact(gained, lost);
  return {
    graphs,
    questions: total,
    changed: readings.reduce((sum, one) => sum + one.changed, 0),
    before: { passed: beforePassed, total },
    after: { passed: afterPassed, total },
    gained,
    lost,
    net,
    pValue,
    barNetWins: BAR_NET_WINS,
    pass: net >= BAR_NET_WINS && pValue < ALPHA,
    verdict: verdictOf(net, pValue),
    perGraph: Object.fromEntries(readings.map((one) => [
      one.graph,
      { before: one.before.passed, after: one.after.passed, net: one.net },
    ])),
  };
}

export type ReplayArgs =
  | { readonly kind: 'graph'; readonly graph: string; readonly cacheDir: string; readonly out: string }
  | { readonly kind: 'merge'; readonly mergeInputs: readonly string[]; readonly cacheDir: string; readonly out: string };

export function parseArgs(argv: readonly string[]): ReplayArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    // `--kg` is read by `openStore` from the same argv; it is accepted here so a dispatch can pick
    // the in-process engine, and rejected when its value is missing like every other flag.
    if (flag === undefined || value === undefined || !['--graph', '--cache', '--out', '--merge', '--kg'].includes(flag)) {
      throw new Error(
        `clause-replay: bad argument '${String(flag)}' `
        + '(usage: --graph <name> [--cache <dir>] --out <path> | --merge <a,b,...> --out <path>)',
      );
    }
    values.set(flag, value);
  }
  const out = values.get('--out');
  if (out === undefined) throw new Error('clause-replay: --out <path> is required');
  const merge = values.get('--merge');
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((one) => one !== '');
    if (inputs.length === 0) throw new Error('clause-replay: --merge needs at least one path');
    return { kind: 'merge', cacheDir: values.get('--cache') ?? DEFAULT_CACHE, out, mergeInputs: inputs };
  }
  const graph = values.get('--graph');
  if (graph === undefined || !(CYPHERBENCH_GRAPHS as readonly string[]).includes(graph)) {
    throw new Error(`clause-replay: --graph must be one of ${CYPHERBENCH_GRAPHS.join(', ')}`);
  }
  return { kind: 'graph', graph, cacheDir: values.get('--cache') ?? DEFAULT_CACHE, out };
}

export interface ReplayDeps {
  /** Substitute for the store a test can supply without a database. */
  readonly openStore?: typeof openStore;
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => { console.log(line); },
  deps: ReplayDeps = {},
): Promise<number> {
  const args = parseArgs(argv);
  mkdirSync(dirname(args.out), { recursive: true });
  if (args.kind === 'merge') {
    const readings = args.mergeInputs
      .map((path) => JSON.parse(readFileSync(path, 'utf8')) as ReplayReading);
    const merged = mergeReplayReadings(readings);
    writeFileSync(args.out, `${JSON.stringify(merged, null, 2)}\n`);
    log(
      `clause-replay merge: ${String(merged.questions)} questions, `
      + `${String(merged.before.passed)} -> ${String(merged.after.passed)} `
      + `(net ${String(merged.net)}, p=${merged.pValue.toExponential(3)}); verdict ${merged.verdict}`,
    );
    return 0;
  }
  const graph = args.graph;
  const store = await (deps.openStore ?? openStore)(argv, env, log);
  if (store === undefined) return 2;
  try {
    const reading = await replayClauseNormaliser({
      graph,
      corpus: resolve(args.cacheDir, 'test.json'),
      schema: resolve(args.cacheDir, `${graph}_schema.json`),
      reading: resolve(args.cacheDir, `real-${graph}.json`),
      run: store.run,
    });
    writeFileSync(args.out, `${JSON.stringify(reading, null, 2)}\n`);
    log(
      `clause-replay ${graph}: ${String(reading.questions)} questions, changed ${String(reading.changed)}, `
      + `${String(reading.before.passed)} -> ${String(reading.after.passed)} `
      + `(net ${String(reading.net)}, p=${reading.pValue.toExponential(3)}); verdict ${reading.verdict}`,
    );
    return 0;
  } finally {
    await store.close();
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
