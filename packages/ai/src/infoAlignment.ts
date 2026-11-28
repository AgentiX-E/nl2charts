/**
 * Training-free, deterministic SQL literal alignment, reproduced from the source-confirmed
 * OpenSearch-SQL `align_correct.py` (`agent_align -> values_check` and `style_align`). Only the
 * zero-LLM half is here: a literal that is not an exact database value but is a near-neighbour
 * of one (cosine above threshold) is rewritten with the database spelling; the `|| ' ' ||`
 * concatenation idiom is rewritten to a comma. The LLM half (wrong-table rewrites, function and
 * style rewrites, correction voting) stays out until an Org-secret dispatch measures it.
 *
 * This is not an accuracy claim: it is a deterministic repair that never invents a value and
 * never touches a literal already present in the database. Every embedding goes through the
 * injected `EmbeddingProvider`, so hash, hosted and user-supplied providers all work.
 */

import { cosine, type EmbeddingProvider, type EmbeddingPurpose } from './embedding.js';
import type { ValueHint } from './columnRecall.js';

/** Options for `alignSqlValues`. */
export interface AlignOptions {
  /** Minimum cosine for a near-miss literal to be rewritten. Source default 0.95. */
  readonly cos?: number;
}

/** One deterministic rewrite, reported so a caller can audit exactly what changed. */
export interface ReplacedLiteral {
  readonly column: string;
  readonly from: string;
  readonly to: string;
  readonly score: number;
}

/** Result of `alignSqlValues`: the repaired SQL and the audit trail of rewrites. */
export interface AlignResult {
  readonly sql: string;
  readonly replaced: readonly ReplacedLiteral[];
}

/** A `column = 'literal'` predicate. The column may be bare or double-quoted. */
interface LiteralPredicate {
  readonly column: string;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

/** Match `col = 'value'` or `"col" = 'value'`, with optional surrounding whitespace. */
const PREDICATE = /("?)([A-Za-z_][A-Za-z0-9_]*)\1\s*=\s*'([^']*)'/g;

/** Extract the literal predicates from a SQL statement with their character offsets. */
function literals(sql: string): LiteralPredicate[] {
  const found: LiteralPredicate[] = [];
  for (const match of sql.matchAll(PREDICATE)) {
    // `matchAll` always supplies an index; the RegExpMatchArray type merely allows undefined.
    const offset = match.index as number;
    found.push({
      column: match[2] as string,
      value: match[3] as string,
      start: offset,
      end: offset + match[0].length,
    });
  }
  return found;
}

/**
 * Rewrite every `x || ' ' || y` to `x, y`. The source uses this as a pure style rule; a value
 * containing this idiom is a column concatenation in a SELECT list, not a filter literal.
 */
export function repairConcatWithSpace(sql: string): string {
  return sql.replace(/\s*\|\|\s*' '\s*\|\|\s*/g, ', ');
}

/**
 * Align SQL literals to database values without an LLM.
 *
 * For each `column = 'value'` predicate, consider only hints of that column. A literal that is
 * already an exact hint value is left untouched. Otherwise, if its embedding is within `cos` of
 * a hint value, the literal is replaced by that hint's spelling — the deterministic
 * `sql.replace` of the source. The nearest hint wins; ties break on value name for a stable arm.
 * Hints of other columns and literals too far from every hint are never touched.
 */
export async function alignSqlValues(
  sql: string,
  hints: readonly ValueHint[],
  provider: EmbeddingProvider,
  options: AlignOptions = {},
): Promise<AlignResult> {
  const predicates = literals(sql);
  if (predicates.length === 0 || hints.length === 0) return { sql, replaced: [] };
  const threshold = options.cos ?? 0.95;

  const byColumn = new Map<string, ValueHint[]>();
  for (const hint of hints) {
    const group = byColumn.get(hint.column);
    if (group === undefined) byColumn.set(hint.column, [hint]);
    else group.push(hint);
  }

  // Embed each distinct (literal value, hint value) as one deduplicated batch: the provider is
  // the only place a network call happens, and a repeated value inside one statement costs once.
  const texts = new Set<string>();
  for (const predicate of predicates) texts.add(predicate.value);
  for (const hint of hints) texts.add(hint.value);
  const embedded = await provider.embed({ texts: [...texts], purpose: 'retrieval-query' as EmbeddingPurpose });
  const vectorOf = new Map<string, readonly number[]>();
  [...texts].forEach((text, index) => vectorOf.set(text, embedded.vectors[index] as readonly number[]));

  const replaced: ReplacedLiteral[] = [];
  // Apply rewrites from the end so earlier offsets stay valid.
  let repaired = sql;
  for (const predicate of [...predicates].reverse()) {
    const group = byColumn.get(predicate.column);
    if (group === undefined || group.length === 0) continue;
    if (group.some((hint) => hint.value === predicate.value)) continue;

    const literalVector = vectorOf.get(predicate.value) as readonly number[];
    let best: ValueHint | undefined;
    let bestScore = -Infinity;
    for (const hint of group) {
      const score = cosine(literalVector, vectorOf.get(hint.value) as readonly number[]);
      if (score < threshold) continue;
      if (score > bestScore || (score === bestScore && best !== undefined && hint.value < best.value)) {
        best = hint;
        bestScore = score;
      }
    }
    if (best === undefined) continue;

    repaired = repaired.slice(0, predicate.start) + repaired.slice(predicate.start).replace(
      `'${predicate.value}'`,
      `'${best.value}'`,
    );
    replaced.push({ column: predicate.column, from: predicate.value, to: best.value, score: bestScore });
  }

  return { sql: repaired, replaced: replaced.reverse() };
}
