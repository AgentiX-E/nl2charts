/**
 * Deterministic gold-value judging for the usability readings.
 *
 * The first two usability readings recorded whether a question produced an answer, not whether the
 * answer was right: `ok` means "an answer arrived inside the turn budget". That is a protocol
 * counter, and reading it as accuracy would be a mistake. This module fixes each of the twelve
 * questions to a gold value and judges an answer by fixed rules, with no model call and no
 * heuristics outside the answer text:
 *
 * - `numbers` — every expected number appears in the answer within tolerance.
 * - `pairs` — every label appears followed within a short span by a number at tolerance.
 * - `labels` — every expected label appears as a whole word.
 * - `refusal` — the answer mentions the absent or non-numeric column and says it is unavailable.
 *
 * The judge is deliberately literal: it does not reason about synonyms the gold does not list,
 * and its limits are stated rather than hidden. A question with no answer is `unanswered`, which
 * is kept apart from `incorrect` so a step-limit failure is not counted as a wrong fact.
 */

export type GoldSpec =
  | { readonly kind: 'numbers'; readonly values: readonly number[]; readonly tolerance?: number }
  | {
      readonly kind: 'pairs';
      readonly pairs: readonly { readonly label: string; readonly value: number }[];
      readonly tolerance?: number;
    }
  | { readonly kind: 'labels'; readonly labels: readonly string[] }
  | { readonly kind: 'refusal'; readonly column: string };

export type AnswerVerdict = 'correct' | 'incorrect' | 'unanswered';

const DEFAULT_TOLERANCE = 0.01;

function numbersIn(text: string): number[] {
  return [...text.matchAll(/\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
}

function near(value: number, expected: number, tolerance: number): boolean {
  return Math.abs(value - expected) <= tolerance;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`\\b${escapeRegExp(word)}\\b`, 'i').test(text);
}

function hasNumber(text: string, expected: number, tolerance: number): boolean {
  return numbersIn(text).some((value) => near(value, expected, tolerance));
}

function hasPair(text: string, label: string, expected: number, tolerance: number): boolean {
  const pattern = new RegExp(`\\b${escapeRegExp(label)}\\b[^0-9\\n]{0,24}(\\d+(?:\\.\\d+)?)`, 'i');
  const match = pattern.exec(text);
  return match !== null && near(Number(match[1]), expected, tolerance);
}

const REFUSAL_V1 = /(no\s+(?:such\s+)?[a-z_]+\s+column|no\s+column|no\s+(?:meaningful\s+)?(?:average|mean)|does\s+not\s+(?:have|contain)|doesn'?t\s+(?:have|contain)|cannot\s+be\s+(?:determined|computed|averaged|calculated|summed)|can'?t\s+be\s+(?:determined|computed|averaged|calculated|summed)|not\s+(?:present|available|found)|not\s+(?:a\s+)?number|not\s+(?:a\s+)?numeric|categorical|missing)/i;

/**
 * Refusal judge v2 (adopted in round 405): the pre-registered paraphrase classes added on top of
 * the v1 phrase list. Each class is literal and auditable, and applies only when the answer also
 * names the column, so a numeric claim or a column-less answer is still refused.
 */
export const REFUSAL_V2_EXTENSIONS = [
  {
    id: 'numeric-absence',
    description: 'states there is no numeric/numerical/quantitative quantity to average or sum',
    pattern: /\bno\s+(?:numeric|numerical|quantitative)\b[^.\n]{0,60}\b(?:average|averaged|mean|sum)\b/i,
  },
  {
    id: 'text-label',
    description: 'states the column is a text/categorical/string label, column, field or value',
    pattern: /\b(?:is|are)\s+(?:a\s+|an\s+)?(?:text|categorical|string)\s+(?:label|labels|column|field|value)s?\b/i,
  },
  {
    id: 'text-label-column',
    description: 'states the column is a text/categorical column of labels or strings',
    pattern: /\b(?:text|categorical|string)\s+(?:column|field)s?\s+of\s+(?:labels|strings|text)\b/i,
  },
  {
    id: 'nothing-to-aggregate',
    description: 'states there is nothing numeric to average, mean or sum',
    pattern: /\bnothing\s+(?:numeric\s+)?to\s+(?:average|mean|sum)\b/i,
  },
] as const;

/** Version of the refusal semantics the deterministic judge implements; v1 remains available for historical receipts. */
export const REFUSAL_JUDGE_VERSION = 'refusal-v2';

function refusalMatches(answer: string, includeV2: boolean): boolean {
  if (REFUSAL_V1.test(answer)) return true;
  return includeV2 && REFUSAL_V2_EXTENSIONS.some((extension) => extension.pattern.test(answer));
}

export function judgeAnswer(answer: string | null, gold: GoldSpec): AnswerVerdict {
  if (answer === null) return 'unanswered';
  const tolerance = 'tolerance' in gold ? (gold.tolerance ?? DEFAULT_TOLERANCE) : DEFAULT_TOLERANCE;
  switch (gold.kind) {
    case 'numbers':
      return gold.values.every((value) => hasNumber(answer, value, tolerance)) ? 'correct' : 'incorrect';
    case 'pairs':
      return gold.pairs.every((pair) => hasPair(answer, pair.label, pair.value, tolerance)) ? 'correct' : 'incorrect';
    case 'labels':
      return gold.labels.every((label) => hasWord(answer, label)) ? 'correct' : 'incorrect';
    case 'refusal':
      return hasWord(answer, gold.column) && refusalMatches(answer, true) ? 'correct' : 'incorrect';
  }
}

/**
 * The pre-v2 refusal rule, kept so historical receipts can be checked against the judge that
 * produced them. Non-refusal gold is unchanged between versions, so it delegates to judgeAnswer.
 */
export function judgeAnswerV1(answer: string | null, gold: GoldSpec): AnswerVerdict {
  if (answer === null) return 'unanswered';
  if (gold.kind !== 'refusal') return judgeAnswer(answer, gold);
  return hasWord(answer, gold.column) && refusalMatches(answer, false) ? 'correct' : 'incorrect';
}
