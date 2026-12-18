/**
 * Training-free, zero-LLM column and value recall, reproduced from the source-confirmed
 * OpenSearch-SQL retriever (arXiv:2502.14913, `src/pipeline/column_retrieve_and_other_info.py`
 * and `src/pipeline/extract_col_value.py`). Only the deterministic half is here: k-gram
 * expansion, question-word injection, cosine recall, union merge, and value hints. The
 * LLM half (column extraction, entity extraction, re-ranking) stays out until an Org-secret
 * dispatch measures its net contribution — this module never calls an LLM and never claims an
 * accuracy gain. It is a recaller, not a scorer.
 *
 * Every embedding goes through an injected `EmbeddingProvider`, so a hash fixture, a hosted
 * endpoint or a user-supplied provider are all acceptable. `createHashEmbeddingProvider` is a
 * real deterministic bag-of-words algorithm and the offline fallback; a hosted provider is the
 * priced path. Dimension drift is rejected by the provider at the boundary, and `cosine` throws
 * on mismatched dimensions, so a wrong vector can never silently produce a plausible rank.
 */

import { cosine, type EmbeddingProvider, type EmbeddingPurpose } from './embedding.js';
import { columnRecallText } from './linking.js';
import type { LinkedColumn, SchemaTable } from './linking.js';

/** Options for `expandQuestionGrams`. */
export interface GramOptions {
  /** Longest contiguous n-gram. Source default is 4. */
  readonly maxN?: number;
  /** Inject question-word hints (who -> name, when -> date, ...). Source default is true. */
  readonly injectQuestionWords?: boolean;
}

/**
 * Question-word hints, source-confirmed from OpenSearch-SQL `get_kgram`: interrogatives are
 * expanded into the schema terms they usually denote, because "who" rarely appears as a column
 * name while "name" and "person" often do.
 */
const QUESTION_WORDS: Readonly<Record<string, readonly string[]>> = {
  who: ['name', 'person'],
  which: ['id'],
  when: ['date'],
  where: ['location', 'country'],
};

/** Split a question into lowercase word tokens; punctuation and digits-only fragments drop. */
function wordTokens(question: string): string[] {
  return (question.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? []).filter((token) => token.length > 1);
}

/**
 * Contiguous 1..maxN grams of the question, deduplicated and in first-seen order, followed by
 * injected question-word hints. The grams are the query side of the vector column recaller.
 */
export function expandQuestionGrams(question: string, options: GramOptions = {}): string[] {
  const maxN = options.maxN ?? 4;
  const inject = options.injectQuestionWords !== false;
  const tokens = wordTokens(question);
  const seen = new Set<string>();
  const grams: string[] = [];
  const add = (gram: string): void => {
    if (seen.has(gram)) return;
    seen.add(gram);
    grams.push(gram);
  };

  const widest = Math.max(0, Math.min(maxN, tokens.length));
  for (let n = 1; n <= widest; n += 1) {
    for (let start = 0; start + n <= tokens.length; start += 1) {
      add(tokens.slice(start, start + n).join(' '));
    }
  }

  if (inject) {
    for (const token of tokens) {
      // `?? []` is not enough: QUESTION_WORDS is an object literal, so an inherited key such
      // as "constructor", "toString" or "valueOf" resolves to an Object.prototype function —
      // truthy, non-null, and not iterable. A real BIRD question contains "constructor", which
      // crashed the retriever before this guard. Only own keys are genuine hints.
      if (!Object.hasOwn(QUESTION_WORDS, token)) continue;
      for (const hint of QUESTION_WORDS[token] ?? []) add(hint);
    }
  }
  return grams;
}

/** Options for `vectorRecallColumns` and `buildValueHints`. */
export interface RecallOptions {
  /** Maximum returned entries. Source column default 4, value default 10. */
  readonly topK?: number;
  /** Minimum cosine to keep an entry. Source column default 0.7, value default 0.65. */
  readonly threshold?: number;
}

/** Embed a batch with a fixed purpose and return vectors, typed for the recallers. */
async function embedAll(
  provider: EmbeddingProvider,
  texts: readonly string[],
  purpose: EmbeddingPurpose,
): Promise<readonly (readonly number[])[]> {
  const response = await provider.embed({ texts, purpose });
  // A hand-written provider is an untrusted boundary like any other: a short list used to surface
  // as a TypeError inside `cosine` on the first missing index and an overlong list silently
  // dropped the extra vectors. Both are refused here by the counts the caller can check.
  if (response.vectors.length !== texts.length) {
    throw new Error(`embedding: provider returned ${String(response.vectors.length)} vectors for ${String(texts.length)} texts`);
  }
  return response.vectors;
}

/**
 * Vector column recall: embed the question grams once, embed each candidate column once, and
 * keep a column when its best gram similarity clears the threshold. Ranking is descending
 * similarity, ties broken by column name so the returned arm is stable across runs and engines.
 * An empty column list or a question with no grams short-circuits without an embed call.
 */
export async function vectorRecallColumns(
  question: string,
  columns: readonly string[],
  provider: EmbeddingProvider,
  options: RecallOptions = {},
): Promise<string[]> {
  const scored = await vectorRecallScored(question, columns, provider, options);
  return scored.map((entry) => entry.column);
}

/** One scored recall result: the indexed text and the cosine that ranked it. */
interface ScoredRecall {
  readonly column: string;
  readonly score: number;
}

/**
 * The single scoring engine shared by `vectorRecallColumns` (ids as bare strings) and
 * `vectorLinkedColumns` (ids paired back to schema objects with their score intact). Two
 * copies of this ranking were the drift the experiment/product split grew on; there is one.
 */
async function vectorRecallScored(
  question: string,
  columns: readonly string[],
  provider: EmbeddingProvider,
  options: RecallOptions,
): Promise<ScoredRecall[]> {
  if (columns.length === 0) return [];
  const grams = expandQuestionGrams(question);
  if (grams.length === 0) return [];

  const topK = options.topK ?? 4;
  const threshold = options.threshold ?? 0.7;
  const [gramVectors, columnVectors] = await Promise.all([
    embedAll(provider, grams, 'retrieval-query'),
    embedAll(provider, columns, 'retrieval-document'),
  ]);

  return columns
    .map((column, index) => {
      const vector = columnVectors[index] as readonly number[];
      let best = -Infinity;
      for (const gramVector of gramVectors) {
        const score = cosine(gramVector, vector);
        if (score > best) best = score;
      }
      return { column, score: best };
    })
    .filter((entry) => entry.score >= threshold)
    .sort((left, right) => right.score - left.score || left.column.localeCompare(right.column))
    .slice(0, Math.max(0, topK));
}

/**
 * Union merge, source-confirmed: `col_pre_update = llm ∪ vector ∪ foreign`. This is
 * deliberately a set union, not Reciprocal Rank Fusion — the existing `linkSchema` keeps its RRF
 * ordering untouched, and this union is an explicit opt-in arm for an ablation, never a silent
 * replacement. First-seen order is preserved for a deterministic prompt.
 */
export function mergeColumns(...groups: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of groups) {
    for (const column of group) {
      if (seen.has(column)) continue;
      seen.add(column);
      merged.push(column);
    }
  }
  return merged;
}

/** A database cell paired with the column it belongs to. */
export interface ValueCandidate {
  readonly column: string;
  readonly value: string;
}

/** A recalled database value with its retrieval score. */
export interface ValueHint extends ValueCandidate {
  readonly score: number;
}

/**
 * Value recall: rank candidate cells by their best similarity to any question gram, with an
 * exact literal match pinned to score 1 so it outranks a merely similar neighbour. This mirrors
 * the source-confirmed `exact-match-first` behaviour of `get_key_col_des`. A zero vector scores 0
 * and cannot divide by zero because `cosine` defines it. Dimension mismatch throws at the
 * boundary rather than returning a wrong hint.
 */
export async function buildValueHints(
  question: string,
  candidates: readonly ValueCandidate[],
  provider: EmbeddingProvider,
  options: RecallOptions = {},
): Promise<ValueHint[]> {
  if (candidates.length === 0) return [];
  const grams = expandQuestionGrams(question);
  if (grams.length === 0) return [];

  const topK = options.topK ?? 10;
  const threshold = options.threshold ?? 0.65;
  const gramVectors = await embedAll(provider, grams, 'retrieval-query');
  const valueVectors = await embedAll(provider, candidates.map((candidate) => candidate.value), 'retrieval-document');
  const lowered = grams.map((gram) => gram.toLowerCase());

  return candidates
    .map((candidate, index) => {
      const vector = valueVectors[index] as readonly number[];
      let best = 0;
      for (const gramVector of gramVectors) {
        const score = cosine(gramVector, vector);
        if (score > best) best = score;
      }
      const exact = grams.some((_gram, gramIndex) => lowered[gramIndex] === candidate.value.toLowerCase());
      return { column: candidate.column, value: candidate.value, score: exact ? 1 : best };
    })
    .filter((hint) => hint.score >= threshold)
    .sort((left, right) => right.score - left.score || left.value.localeCompare(right.value))
    .slice(0, Math.max(0, topK));
}

/**
 * Turn zero-LLM vector column recall into the `LinkedColumn[]` the product prompt renders.
 *
 * This is the seam the experiment/product split left open (r224 → r225): the harness mapped
 * `vectorRecallColumns` output back to `table.column` ids and scored them on the side, while
 * `buildAskMessages` filled "Likely columns" from the lexical linker alone. Here the same
 * `columnRecallText` index feeds the vector recall, each returned text maps back to its exact
 * schema id, and each result is tagged `recalledBy: ['vector']` so `mergeLinkedColumns` can
 * union it with the lexical arm without ever summing scores from different scales.
 *
 * The caller decides whether to inject the result. Nothing here calls an LLM, changes the
 * shipped prompt by default, or claims an accuracy gain — it is an opt-in recaller for an
 * execution-side ablation, and the score is the cosine that produced the ranking.
 */
/**
 * Resolve the opt-in vector recall a product or experiment ask injects into the prompt.
 *
 * A missing provider returns `undefined`, not an empty array, so the caller can omit the field
 * entirely and `buildAskMessages` renders the byte-identical lexical prompt — no recall call,
 * no extra tokens. A present provider (hash, hosted, or user-supplied) takes the exact same
 * `vectorLinkedColumns` path the measured union arm uses, which is what removes the
 * experiment/product split: there is one recaller, one index text, one injection point. The
 * empty-schema case returns `[]` without calling the provider, so an opt-in ask on a schema
 * with no columns still embeds nothing.
 */
export async function resolveExtraLinked(
  question: string,
  schema: readonly SchemaTable[],
  provider: EmbeddingProvider | undefined,
  options: RecallOptions = {},
): Promise<readonly LinkedColumn[] | undefined> {
  if (provider === undefined) return undefined;
  return vectorLinkedColumns(question, schema, provider, options);
}

export async function vectorLinkedColumns(
  question: string,
  schema: readonly SchemaTable[],
  provider: EmbeddingProvider,
  options: RecallOptions = {},
): Promise<LinkedColumn[]> {
  if (schema.length === 0) return [];

  // One id per (table, column) in schema order, and its single-source indexed text. An empty
  // text cannot collide with another because the qualified id is always its first token.
  const ids: string[] = [];
  const texts: string[] = [];
  for (const table of schema) {
    for (const column of table.columns) {
      ids.push(`${table.table}.${column.name}`);
      texts.push(columnRecallText(table, column));
    }
  }

  const kept = await vectorRecallScored(question, texts, provider, options);
  const idByText = new Map(texts.map((text, index) => [text, ids[index] as string]));
  return kept.map((entry) => {
    const id = idByText.get(entry.column) as string;
    const separator = id.indexOf('.');
    return {
      table: id.slice(0, separator),
      column: id.slice(separator + 1),
      score: entry.score,
      recalledBy: ['vector'],
    };
  });
}
