/**
 * Embedding-based column grounding: the semantic tier beside the five lexical levels.
 *
 * Round 503 measured the lexical tier against the corpus: it mentions only 47.38% of the unique
 * gold fields on dev (45.10% on test), so half the columns the golds actually use are named by
 * paraphrase rather than by token. Embeddings close that gap, and this module is the pure half of
 * the tier: cosine over vectors a caller supplies, a floor so unrelated columns score nothing, and
 * a merge that never lowers a lexical mention.
 *
 * **No network and no provider here.** A caller (the embedding provider in `embed-grounding.ts`)
 * produces the vectors; every function in this module is a pure function of its arguments, so the
 * merge is replayable and testable without a key, a clock or a socket. A semantic mention never
 * outranks an exact lexical mention: the ceiling is deliberately below 1.0 so that a column the
 * question names verbatim keeps its precedence.
 */
import type { GroundingMap, Mention } from './types.js';

/** Cosine below this floor is treated as no evidence: unrelated columns sit around zero. */
export const SEMANTIC_FLOOR = 0.3;

/** The highest score a semantic mention can carry; below `exact-name` (1.0) by construction. */
export const SEMANTIC_CEIL = 0.85;

/** How many columns one question may gain a semantic mention for, best first. */
export const SEMANTIC_TOP = 4;

/** Cosine similarity of two vectors. A zero vector scores 0; mismatched dimensions throw. */
export function cosineOf(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) {
    throw new Error(`semantic: dimension mismatch ${String(left.length)} vs ${String(right.length)}`);
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] as number;
    const b = right[index] as number;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/**
 * Map a cosine to a mention score in [0, SEMANTIC_CEIL], rounded to two decimals.
 *
 * Linear between `SEMANTIC_FLOOR` (score 0) and 1.0 (score `SEMANTIC_CEIL`), so the ordering of
 * cosines is preserved and a floor hit earns nothing rather than a tiny positive score.
 */
export function semanticScoreOf(similarity: number): number {
  if (similarity <= SEMANTIC_FLOOR) return 0;
  const scaled = (SEMANTIC_CEIL * (similarity - SEMANTIC_FLOOR)) / (1 - SEMANTIC_FLOOR);
  return Math.round(Math.min(SEMANTIC_CEIL, scaled) * 100) / 100;
}

/**
 * The semantic mentions of one question: at most `SEMANTIC_TOP` columns, best cosine first, ties
 * broken by field name so the order is deterministic across engines.
 *
 * A column without a vector is skipped rather than scored zero: a missing vector is missing
 * evidence, and writing a zero entry would make the field look mentioned to `byField.has`.
 */
export function semanticMentions(
  questionVector: readonly number[],
  columns: readonly string[],
  vectors: ReadonlyMap<string, readonly number[]>,
): Mention[] {
  const out: Mention[] = [];
  for (const field of columns) {
    const vector = vectors.get(field);
    if (vector === undefined) continue;
    const score = semanticScoreOf(cosineOf(questionVector, vector));
    if (score <= 0) continue;
    out.push({ field, kind: 'semantic', score });
  }
  out.sort((left, right) => right.score - left.score || left.field.localeCompare(right.field));
  return out.slice(0, SEMANTIC_TOP);
}

/**
 * Merge semantic mentions into a lexical grounding map, keeping the stronger mention per column.
 *
 * The lexical mention wins every tie: a column named verbatim must not be downgraded to a semantic
 * score by a vector that happens to be close. A column the lexical tier never mentions acquires a
 * semantic mention, and the resulting map keeps one mention per field, sorted by descending score.
 */
export function augmentGrounding(base: GroundingMap, extra: readonly Mention[]): GroundingMap {
  const best = new Map<string, Mention>();
  for (const mention of base.mentions) best.set(mention.field, mention);
  for (const mention of extra) {
    const current = best.get(mention.field);
    if (current === undefined || mention.score > current.score) best.set(mention.field, mention);
  }
  const mentions = [...best.values()].sort(
    (left, right) => right.score - left.score || left.field.localeCompare(right.field),
  );
  const byField = new Map<string, readonly Mention[]>();
  for (const mention of mentions) byField.set(mention.field, [mention]);
  return { mentions, byField, cues: base.cues };
}
