/**
 * Lexical intent grounding: what the question says about the table's columns, in five levels of
 * evidence, and which chart decisions the question's wording supports.
 *
 * The nvBench 2.0 questions are generated from a seed chart by replacing column concepts with
 * natural-language phrases, so a column named in the gold is almost always named in the question —
 * either literally, through its words ("author order" for `authorder`), through one of its values
 * ("comedy" for a genre column), or through a word it shares. This module turns those four
 * observations into a score per column without a model, so the selector can tell a chosen column
 * from a merely present one.
 *
 * **No gold, no clock, no network.** Every function is a pure function of its arguments. A question
 * whose wording matches nothing scores nothing; that is a fact, not an error, and the caller may
 * then spend a model call if its budget allows.
 */
import {
  AGGREGATES,
  CHANNELS,
  type Aggregate,
  type Channel,
  type ChartMark,
  type Cues,
  type FieldType,
  type FilterCue,
  type GroundingMap,
  type Mention,
  type SchemaView,
} from './types.js';

/** Words that carry no column evidence in these questions. `by` is kept out of token sets but the
 * phrase is read separately for the `groupBy` cue. */
export const STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'of', 'for', 'in', 'on', 'to', 'and', 'or', 'by', 'with', 'is', 'are', 'was',
  'be', 'been', 'that', 'this', 'these', 'those', 'which', 'what', 'how', 'show', 'display', 'plot',
  'draw', 'give', 'give me', 'me', 'as', 'at', 'from', 'each', 'per', 'using', 'there', 'their',
  'it', 'its', 'we', 'you', 'into', 'than', 'then', 'when', 'where', 'who', 'all', 'any', 'does',
  'do', 'has', 'have', 'can', 'will', 'would', 'should', 'please', 'chart', 'graph', 'figure',
]);

/**
 * Lowercase, strip punctuation to spaces, collapse whitespace. Letters and digits of any script stay;
 * a decimal point between two digits stays so "3.5" is one token and not "3 5".
 */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/(\d)\.(\d)/g, '$1\u0001$2')
    .replace(/[^\p{L}\p{N}\u0001]+/gu, ' ')
    .replace(/\u0001/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lowercased text that keeps digits, decimal points and minus signs for numeric cue parsing. */
function numericTextOf(question: string): string {
  return question
    .toLowerCase()
    .replace(/[\u2012\u2013\u2014\u2212]/g, '-')
    .replace(/[^\p{L}\p{N}.\-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A light English stem, enough for the plural forms these questions use ("authors" → "author",
 * "categories" → "category"). Deliberately not a full Porter stemmer: over-stemming merges
 * distinct column names (`size`/`sizes` is wanted, `gas`/`ga` is not).
 */
export function stem(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

/** Content tokens of a phrase: normalised, stopword-filtered, stemmed, deduplicated in order. */
export function tokensOf(text: string): string[] {
  const out: string[] = [];
  for (const raw of normalizeText(text).split(' ')) {
    if (raw.length === 0 || STOPWORDS.has(raw)) continue;
    const token = stem(raw);
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

/** The words of a column name: camelCase and snake_case split, lowercased, stemmed. */
export function columnTokens(column: string): string[] {
  const spaced = column.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const tokens: string[] = [];
  for (const raw of normalizeText(spaced).split(' ')) {
    if (raw.length === 0) continue;
    const token = stem(raw);
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

/** Whether `needle` appears as a contiguous run inside `haystack`. */
function containsSequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const limit = haystack.length - needle.length;
  for (let start = 0; start <= limit; start += 1) {
    let ok = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/** The value strings a column's schema examples carry, as strings or numbers. */
function exampleValuesOf(schema: SchemaView, column: string): unknown[] {
  const examples = schema.examples?.[column];
  return Array.isArray(examples) ? examples : [];
}

/** Whether the question names one of the column's example values. */
function namesValue(normalizedQuestion: string, questionTokens: readonly string[], schema: SchemaView, column: string): boolean {
  for (const value of exampleValuesOf(schema, column)) {
    if (typeof value === 'string') {
      const normalized = normalizeText(value);
      if (normalized.length >= 3 && ` ${normalizedQuestion} `.includes(` ${normalized} `)) return true;
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value) && questionTokens.includes(String(value))) return true;
  }
  return false;
}

/**
 * The strongest lexical mention of each column in a question.
 *
 * Levels, in descending order: the column's phrase appears verbatim (1.0); one of its example values
 * appears (0.9); every token of its name appears (0.8); at least half its tokens appear and one of
 * them is a long word (0.4–0.5). A column with no evidence has no entry rather than a zero entry.
 */
export function mentionsOf(question: string, schema: SchemaView): Mention[] {
  const normalizedQuestion = normalizeText(question);
  const questionTokens = tokensOf(question);
  const questionSet = new Set(questionTokens);
  const mentions: Mention[] = [];
  for (const column of schema.columns) {
    const tokens = columnTokens(column);
    if (tokens.length === 0) continue;
    let best: Mention | undefined;
    if (containsSequence(questionTokens, tokens)) {
      best = { field: column, kind: 'exact-name', score: 1 };
    } else if (namesValue(normalizedQuestion, questionTokens, schema, column)) {
      best = { field: column, kind: 'value', score: 0.9 };
    } else {
      const matched = tokens.filter((token) => questionSet.has(token));
      const longest = Math.max(...tokens.map((token) => token.length));
      const hasLongMatch = matched.some((token) => token.length >= 4);
      if (matched.length === tokens.length && longest >= 3) {
        best = { field: column, kind: 'token', score: 0.8 };
      } else if (matched.length > 0 && longest >= 4 && hasLongMatch && matched.length * 2 >= tokens.length) {
        best = { field: column, kind: 'alias', score: Math.round((0.3 + 0.2 * (matched.length / tokens.length)) * 100) / 100 };
      } else if (tokens.length === 1 && longest >= 4) {
        // A run-together column name ("authorder") against the question's words ("author order"):
        // the name contains or is contained in a long question word.
        const joined = tokens[0] as string;
        if (questionTokens.some((token) => token.length >= 4 && (joined.includes(token) || token.includes(joined)))) {
          best = { field: column, kind: 'alias', score: 0.45 };
        }
      }
    }
    if (best !== undefined) mentions.push(best);
  }
  return mentions.sort((left, right) => right.score - left.score || left.field.localeCompare(right.field));
}

/** Whether a channel accepts a column of this type. Unknown types are accepted: no map is no evidence. */
export function compatible(channel: Channel, type: FieldType | undefined): boolean {
  if (type === undefined) return true;
  if (channel === 'x') return true;
  if (channel === 'y') return true;
  if (channel === 'theta') return type === 'quantitative';
  if (channel === 'color') return type === 'category';
  return type === 'quantitative';
}

/** The columns compatible with a channel, best grounded first, ties broken by schema order. */
export function rankedFields(schema: SchemaView, grounding: GroundingMap, channel: Channel): string[] {
  const bestScore = (field: string): number => {
    const list = grounding.byField.get(field);
    if (list === undefined || list.length === 0) return 0;
    return (list[0] as Mention).score;
  };
  const ranked = schema.columns
    .map((field, order) => ({ field, order, score: compatible(channel, schema.types[field]) ? bestScore(field) : -1 }))
    .filter((entry) => entry.score >= 0);
  ranked.sort((left, right) => right.score - left.score || left.order - right.order);
  return ranked.map((entry) => entry.field);
}

/** Which aggregates the question's wording asks for, in `AGGREGATES` order. */
function aggregatesOf(tokens: ReadonlySet<string>, normalized: string): Aggregate[] {
  const present: Record<Aggregate, boolean> = {
    count: tokens.has('count') || tokens.has('number') || tokens.has('frequency') || /\bhow many\b/.test(normalized),
    sum: tokens.has('total') || tokens.has('sum') || tokens.has('combined'),
    mean: tokens.has('average') || tokens.has('mean') || tokens.has('avg'),
    min: tokens.has('lowest') || tokens.has('minimum') || tokens.has('min') || tokens.has('smallest')
      || tokens.has('least') || tokens.has('fewest'),
    max: tokens.has('highest') || tokens.has('maximum') || tokens.has('max') || tokens.has('largest')
      || tokens.has('greatest') || tokens.has('most') || tokens.has('top'),
  };
  return AGGREGATES.filter((aggregate) => present[aggregate]);
}

/** Which marks the question's wording suggests, in `CHART_MARKS` order. */
function marksOf(tokens: ReadonlySet<string>, normalized: string): ChartMark[] {
  const present: Record<ChartMark, boolean> = {
    bar: tokens.has('compare') || tokens.has('comparison') || tokens.has('ranking') || tokens.has('rank') || tokens.has('bar'),
    line: tokens.has('trend') || tokens.has('trends') || tokens.has('line') || /\bover time\b/.test(normalized)
      || /\bby (year|month|quarter|date)\b/.test(normalized),
    point: tokens.has('relationship') || tokens.has('correlation') || tokens.has('scatter') || tokens.has('point')
      || tokens.has('versus') || tokens.has('vs') || tokens.has('against'),
    rect: tokens.has('heatmap'),
    arc: tokens.has('proportion') || tokens.has('percentage') || tokens.has('share')
      || tokens.has('composition') || tokens.has('breakdown') || tokens.has('pie'),
    boxplot: tokens.has('distribution') || tokens.has('spread') || tokens.has('quartile') || tokens.has('variation')
      || tokens.has('boxplot'),
  };
  return (['bar', 'line', 'point', 'rect', 'arc', 'boxplot'] as const).filter((mark) => present[mark]);
}

/** Numeric comparison cues, in the order the patterns are tried. */
function filtersOf(question: string): FilterCue[] {
  const normalized = numericTextOf(question);
  const patterns: ReadonlyArray<readonly [FilterCue['op'], RegExp]> = [
    ['gte', /\b(?:at least|greater than or equal to|not less than|no less than)\s+(-?\d+(?:\.\d+)?)/g],
    ['gte', /\b(-?\d+(?:\.\d+)?)\s+or (?:higher|more|above|greater)\b/g],
    ['lte', /\b(?:at most|less than or equal to|no more than|not more than)\s+(-?\d+(?:\.\d+)?)/g],
    ['lte', /\b(-?\d+(?:\.\d+)?)\s+or (?:lower|less|fewer|below)\b/g],
    ['gt', /\b(?:greater than|more than|above|higher than|over|exceeding)\s+(-?\d+(?:\.\d+)?)/g],
    ['lt', /\b(?:less than|fewer than|below|under)\s+(-?\d+(?:\.\d+)?)/g],
  ];
  const out: FilterCue[] = [];
  for (const [op, pattern] of patterns) {
    for (const match of normalized.matchAll(pattern)) {
      const value = Number(match[1]);
      if (!Number.isFinite(value)) continue;
      if (out.some((cue) => cue.op === op && cue.value === value)) continue;
      out.push({ op, value });
    }
  }
  return out;
}

/** Everything the question's wording implies: aggregates, marks, bin, grouping and numeric filters. */
export function cuesOf(question: string): Cues {
  const normalized = normalizeText(question);
  const tokens = new Set(tokensOf(question));
  return {
    aggregates: aggregatesOf(tokens, normalized),
    marks: marksOf(tokens, normalized),
    bin: ['year', 'years', 'month', 'months', 'quarter', 'quarters', 'date', 'dates', 'daily', 'monthly', 'yearly', 'time']
      .some((word) => tokens.has(word)),
    groupBy: normalized.includes(' by ') || /\b(each|per)\b/.test(normalized),
    filters: filtersOf(question),
  };
}

/** Mentions plus cues, with mentions indexed by field for O(1) lookups. */
export function groundingOf(question: string, schema: SchemaView): GroundingMap {
  const mentions = mentionsOf(question, schema);
  const byField = new Map<string, Mention[]>();
  // `mentionsOf` emits at most one mention per column, so each key has exactly one entry.
  for (const mention of mentions) byField.set(mention.field, [mention]);
  return { mentions, byField, cues: cuesOf(question) };
}

/** The channels a channel word refers to, exported so callers can validate a name once. */
export function channelOf(name: string): Channel | undefined {
  return (CHANNELS as readonly string[]).includes(name) ? (name as Channel) : undefined;
}
