/**
 * A published system's answers, scored by this repository's own measure.
 *
 * ## Why a competitor's output belongs in the harness
 *
 * A new instrument has no number that can be trusted, only numbers it produces. The way to earn
 * trust in a scorer is to point it at answers somebody else published *with a score attached*, and
 * see whether it reproduces that score. Spider4SPARQL ships the zero-shot GPT-3.5 predictions for
 * all 1,034 dev questions, and the paper reports 8% execution accuracy for them: if this module
 * reads 8% on its own comparison, the comparison agrees with the benchmark's, and every later row
 * computed the same way is comparable to the published table. If it reads 30%, the scorer is
 * wrong and the finding is the scorer.
 *
 * ## What the file holds
 *
 * One row per question: `db_id`, `natural_language_question`, the prompt that was sent, and
 * `predicted_sparql`. The prompt is not read here — it is the system's own scaffolding, and
 * scoring it would score the prompt. The query is run as the system wrote it, which is the only
 * thing a reader of the published table would recognise as its answer.
 *
 * ## Attribution is a queue, not a lookup
 *
 * Two questions in one database can be worded identically — `How many singers do we have?` appears
 * twice in the dev set with the same gold — and a map keyed on the text would score the first
 * prediction twice and lose the second. So predictions are queued per `(graph, question)` and
 * consumed in order, which is the order the file states them in, and the leftovers in either
 * direction are counted rather than dropped.
 */
import { readFileSync } from 'node:fs';

/** One system answer, as the published file states it. */
export interface Prediction {
  readonly kg: string;
  readonly question: string;
  readonly query: string;
}

/** A pair of one question with the answer that was written for it. */
export interface Attributed<T> {
  readonly pair: T;
  readonly prediction: Prediction;
}

/** What could not be attributed, in both directions. */
export interface Attribution<T> {
  readonly matched: readonly Attributed<T>[];
  readonly pairsWithoutPrediction: number;
  readonly predictionsWithoutPair: number;
}

function fail(index: number, why: string): never {
  throw new Error(`prediction ${String(index)}: ${why}`);
}

/** The predictions in a parsed file. Every row is checked, and a failure names its position. */
export function predictionsOf(parsed: unknown): Prediction[] {
  if (!Array.isArray(parsed)) throw new Error('the predictions are not an array of rows');
  return parsed.map((item, offset) => {
    const index = offset + 1;
    if (typeof item !== 'object' || item === null) fail(index, 'not an object');
    const row = item as { db_id?: unknown; natural_language_question?: unknown; predicted_sparql?: unknown };
    if (typeof row.db_id !== 'string' || row.db_id.length === 0) fail(index, 'db_id is not a name');
    if (typeof row.natural_language_question !== 'string' || row.natural_language_question.length === 0) {
      fail(index, 'natural_language_question is not a question');
    }
    if (typeof row.predicted_sparql !== 'string') fail(index, 'predicted_sparql is not a string');
    return { kg: row.db_id.toLowerCase(), question: row.natural_language_question.trim(), query: row.predicted_sparql };
  });
}

/** The predictions in a file on disk. */
export function loadPredictions(path: string): Prediction[] {
  return predictionsOf(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

function keyOf(kg: string, question: string): string {
  return `${kg.toLowerCase()}\u0000${question.trim()}`;
}

/**
 * Pair each question with the answer written for it.
 *
 * The queue is what makes a repeated question work; the graph name is lower-cased on both sides
 * for the same reason the file names are (`cre_Doc_Template_Mgt` against `cre_doc_template_mgt`).
 */
export function attribute<T extends { readonly kg: string; readonly question: string }>(
  pairs: readonly T[],
  predictions: readonly Prediction[],
): Attribution<T> {
  const queues = new Map<string, Prediction[]>();
  for (const prediction of predictions) {
    const key = keyOf(prediction.kg, prediction.question);
    const queue = queues.get(key);
    if (queue === undefined) queues.set(key, [prediction]);
    else queue.push(prediction);
  }
  const matched: Attributed<T>[] = [];
  let pairsWithoutPrediction = 0;
  for (const pair of pairs) {
    const queue = queues.get(keyOf(pair.kg, pair.question));
    const prediction = queue?.shift();
    if (prediction === undefined) {
      pairsWithoutPrediction += 1;
      continue;
    }
    matched.push({ pair, prediction });
  }
  let predictionsWithoutPair = 0;
  for (const queue of queues.values()) predictionsWithoutPair += queue.length;
  return { matched, pairsWithoutPrediction, predictionsWithoutPair };
}
