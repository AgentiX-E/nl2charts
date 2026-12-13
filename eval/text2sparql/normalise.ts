/**
 * The corrections that cost nothing, measured on a fixed answer file.
 *
 * ## What this is, and what it is not
 *
 * Two corrections in the pipeline are lookups rather than turns: the grouping normalisation rewrites
 * an aggregate clause into one the engine accepts, and the vocabulary repair rewrites a name the
 * graph does not hold into the spelling the schema declared. Neither asks a model anything, so
 * neither is a sample — the same answers and the same archive produce the same result, and the
 * difference they make can be read off one file without a second dispatch.
 *
 * That is the whole reason this entry point exists. Measuring them by re-running the arm would cost
 * the two turns again and would mix their effect with the arm's own noise, which round 334 measured
 * at 4.24% of verdicts: a +1.06 point mechanism inside a ±4% sample is unreadable. Measuring them
 * here holds every other factor fixed — same questions, same answers, same graphs, same scorer — and
 * the only thing that moves is the text of an answer that returned nothing.
 *
 * ## Why the turns cannot fire from here
 *
 * The pass is given a provider that refuses to be called. A run of this tool that spent money would
 * have to be a bug, so the failure is an exception rather than a bill: `repairPass` only reaches its
 * provider when a turn is enabled or a statement would not run, and `emptyTurn` is never set here.
 *
 * ## What it writes
 *
 * The corrected answers, in the published shape, and the pass's own report beside them — the same
 * two files a repair dispatch writes, so the scorer and the tests read this reading exactly as they
 * read that one.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { runIfEntry } from '../graph/entry.js';
import { graphsOf, openerOf, type ArmPrediction } from './arm.js';
import { loadPairs } from './corpus.js';
import { kgFilesIn } from './kg.js';
import { attribute, predictionsOf } from './reference.js';
import { describeRepair, repairPass, type RepairReport } from './repair.js';
import { DEFAULT_CORPUS } from './run.js';

export interface NormaliseArgs {
  readonly kgDir: string;
  readonly corpus: string;
  readonly answers: string;
  readonly out: string;
  readonly maxTokens: number;
  readonly concurrency: number;
  readonly statementMs?: number;
  readonly log?: (line: string) => void;
}

const KNOWN_FLAGS = new Set([
  'kg-dir', 'corpus', 'answers', 'out', 'max-tokens', 'concurrency', 'statement-budget',
]);

/** The arguments, or the exception that says which one is wrong. */
export function parseNormaliseArgs(argv: readonly string[]): Omit<NormaliseArgs, 'log'> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) throw new Error(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  const kgDir = values.get('kg-dir');
  if (kgDir === undefined) throw new Error('--kg-dir is required: the answers are only readable against a graph');
  const answers = values.get('answers');
  if (answers === undefined) throw new Error('--answers is required: this tool corrects an answer file');
  const out = values.get('out');
  if (out === undefined) throw new Error('--out is required: this tool writes the corrected answers');
  const maxTokens = Number(values.get('max-tokens') ?? 512);
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) throw new Error('--max-tokens must be a positive integer');
  const concurrency = Number(values.get('concurrency') ?? 4);
  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new Error('--concurrency must be a positive integer');
  }
  const budget = values.get('statement-budget');
  const seconds = budget === undefined ? undefined : Number(budget);
  if (budget !== undefined && (!Number.isFinite(seconds) || (seconds as number) < 0)) {
    throw new Error(`--statement-budget must be a number of seconds, not ${budget}`);
  }
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    answers,
    out,
    maxTokens,
    concurrency,
    ...(seconds === undefined ? {} : { statementMs: Math.round(seconds * 1000) }),
  };
}

/**
 * A provider that refuses to answer.
 *
 * The pass is a rewrite of text, and a rewrite that called a model would be the turn this tool exists
 * to keep out of the reading. Throwing is the only honest behaviour: a silent fallback would let a
 * misconfigured run produce a number that looks like a free correction and cost money.
 */
export function refusingProvider(): LlmProvider {
  return {
    id: 'none',
    model: 'none',
    complete: () => {
      throw new Error('normalise: this pass makes no calls, and a call was attempted');
    },
  };
}

/** The corrected answers, and the pass's report. */
export async function normaliseAnswers(settings: NormaliseArgs): Promise<RepairReport> {
  const log = settings.log ?? ((line: string) => { console.log(line); });
  const pairs = loadPairs(settings.corpus);
  const parsed = predictionsOf(JSON.parse(readFileSync(settings.answers, 'utf8')) as unknown);
  // Paired by the question rather than by the `index` field, because the field is the file's claim
  // about itself: an answer file that renumbered its rows would rewrite the wrong answers, and the
  // corpus is the authority this harness already trusts everywhere else.
  const matched = attribute(pairs, parsed);
  if (matched.pairsWithoutPrediction > 0 || matched.predictionsWithoutPair > 0) {
    log(
      `normalise: ${String(matched.pairsWithoutPrediction)} questions have no answer, `
      + `${String(matched.predictionsWithoutPair)} answers have no question`,
    );
  }
  const rows: ArmPrediction[] = matched.matched.map(({ pair, prediction }) => ({
    index: pair.index,
    db_id: pair.kg,
    natural_language_question: pair.question,
    predicted_sparql: prediction.query,
    refused: prediction.query.trim() === '',
  }));
  const { schemas } = graphsOf(settings.kgDir, (line) => log(line));
  const report = await repairPass({
    rows,
    pairs,
    schemas,
    open: openerOf(kgFilesIn(settings.kgDir), settings.statementMs),
    provider: refusingProvider(),
    repairCall: false,
    maxTokens: settings.maxTokens,
    concurrency: settings.concurrency,
    log,
  });
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report.rows, null, 1)}\n`);
  writeFileSync(
    settings.out.replace(/\.json$/u, '-reading.json'),
    `${JSON.stringify({ ...report, rows: undefined }, null, 2)}\n`,
  );
  for (const line of describeRepair(report)) log(line);
  log(`wrote ${settings.out} (${String(report.rows.length)} answers)`);
  return report;
}

/** The entry point a `package.json` script calls. */
export async function main(argv: readonly string[]): Promise<number> {
  await normaliseAnswers(parseNormaliseArgs(argv));
  return 0;
}

/** One line, and a non-zero exit: the only line a failed dispatch prints. */
export function onFailure(error: unknown): number {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)).catch(onFailure));
