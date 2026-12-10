/**
 * Retrieved worked examples: the input side of the few-shot lever (+6.60 in the rival's ablation).
 *
 * **Why retrieval is here and not in the product.** Which examples to show is a decision about a
 * corpus — its questions, its graphs, its vocabulary. The product has no corpus, and a library that
 * shipped one would be shipping somebody else's data. So the product accepts a function that
 * returns examples (see `GraphLlmOptions.exemplars`) and this module is the function this repository
 * passes to it.
 *
 * **Why lexical and not an embedding index.** Two reasons, and the second is the one that decides
 * it. First, the embedding backend this repository reaches for is quota-bound and has already
 * returned 429 once in the middle of a campaign; a retriever that cannot be re-run is a reading that
 * cannot be repeated. Second, a lexical score is inspectable: when one example out of three is the
 * reason a question moved, the token that matched it is in the log, and no vector is. If the lexical
 * version measures short of the rival's +6.60, the next step is a better *ranking* — and that
 * comparison needs a baseline whose behaviour per question is knowable.
 *
 * The two ways a retriever lies are checked here rather than discovered in a reading:
 *
 * 1. **Another schema's names.** An example from `movie` shown for a question about `nba` teaches
 *    `actedIn` in a graph that has no such type. `graph` is therefore a required field and a hard
 *    filter, not a tiebreaker.
 * 2. **The question's own answer.** A training row that duplicates a test question turns few-shot
 *    into an answer lookup, and the reading would be a measurement of the split's hygiene. The
 *    question asked is excluded by normalized text, not by id, because the release's ids are not
 *    guaranteed disjoint across splits.
 */
import { readFileSync } from 'node:fs';

/** One released question and the query it was answered with. */
export interface Exemplar {
  readonly qid: string;
  readonly graph: string;
  readonly question: string;
  readonly query: string;
}

/**
 * A document is its tokens and their weights, computed once: the same question is scored on every
 * retrieval, and a weight that had to be looked up per question would be a lookup with a default —
 * which is a branch that can never be taken and a number that can never be checked.
 */
interface Document {
  readonly example: Exemplar;
  readonly weights: ReadonlyMap<string, number>;
  readonly length: number;
}

export interface ExemplarIndex {
  readonly documents: readonly Document[];
  readonly examples: readonly Exemplar[];
  /** How many documents a word appears in, which is what makes a word rare. */
  readonly documentFrequency: ReadonlyMap<string, number>;
  readonly vocabulary: number;
  readonly byGraph: ReadonlyMap<string, number>;
}

/** The default is the rival's k, so a reading of this lever is a reading of the same construction. */
export const DEFAULT_EXEMPLARS = 3;

/**
 * Words that appear in the question but say nothing about which query answers it.
 *
 * Kept deliberately short. Every word added here is a word the retriever can no longer use, and the
 * corpus's own questions are the only authority on which ones carry no signal — this list holds the
 * interrogatives, the articles and the copulas, and nothing that names a shape (`list`, `count`,
 * `average` all stay, because they are what an example's query looks like).
 */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'do', 'does', 'did', 'done', 'has', 'have', 'had', 'having',
  'can', 'could', 'would', 'should', 'shall', 'will', 'may', 'might', 'must',
  'this', 'that', 'these', 'those', 'it', 'its', 'their', 'there', 'they', 'them',
  'he', 'she', 'his', 'her', 'we', 'our', 'you', 'your', 'i', 'my', 'me',
  'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how',
  'not', 'no', 'any', 'all', 'each', 'every', 'some', 'such', 'than', 'then', 'also', 'only',
  'into', 'over', 'under', 'between', 'about', 'more', 'most', 'other', 'same', 'so',
]);

/**
 * The words a question is made of.
 *
 * Lowercased; split on anything that is not a letter or a digit, which is what keeps `1996` and
 * `nba` whole; one-letter tokens dropped, because they are punctuation with a vowel in them.
 * Numbers are kept: a question about 1996 is not a question about 1997, and a retriever that
 * conflated them would rank the wrong example first with a straight face.
 */
export function tokensOf(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.filter((word) => word.length > 1 && !STOPWORDS.has(word));
}

function requiredString(value: unknown, path: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${path}.${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Read the released training split.
 *
 * Refuses rather than filters. A parser that skipped bad rows would report an index size that
 * depends on how many rows were bad, and the next question — "did the reading move because
 * retrieval improved or because four hundred rows disappeared?" — would have no answer in the
 * artifact.
 */
export function parseTrain(raw: unknown): Exemplar[] {
  if (!Array.isArray(raw)) throw new Error('the training split must be a list of questions');
  return raw.map((entry, index) => {
    const path = `train[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${path} must be an object`);
    }
    const row = entry as Record<string, unknown>;
    const qid = typeof row.qid === 'string' && row.qid.trim() !== '' ? row.qid.trim() : `train-${index}`;
    return {
      qid,
      graph: requiredString(row.graph, path, 'graph'),
      question: requiredString(row.nl_question, path, 'nl_question'),
      query: requiredString(row.gold_cypher, path, 'gold_cypher'),
    };
  });
}

/**
 * Two passes: count the documents each word appears in, then weight the words.
 *
 * Two passes rather than one because a weight depends on the final counts — the first document
 * read cannot know how rare its words are — and a first pass that returned a provisional weight
 * would be a number every later reading has to remember not to trust.
 */
export function buildIndex(examples: readonly Exemplar[]): ExemplarIndex {
  const documentFrequency = new Map<string, number>();
  const byGraph = new Map<string, number>();
  const tokenized: { readonly example: Exemplar; readonly tokens: ReadonlySet<string> }[] = [];
  for (const example of examples) {
    const tokens = new Set(tokensOf(example.question));
    for (const token of tokens) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    byGraph.set(example.graph, (byGraph.get(example.graph) ?? 0) + 1);
    tokenized.push({ example, tokens });
  }
  const total = tokenized.length;
  const documents: Document[] = tokenized.map(({ example, tokens }) => {
    const weights = new Map<string, number>();
    for (const token of tokens) {
      // A word in one document of fifty thousand is worth more than `team`, which is the whole
      // reason a lexical retriever can beat "the three longest questions" at all.
      const df = documentFrequency.get(token) as number;
      weights.set(token, Math.log((total + 1) / (df + 1)) + 1);
    }
    return { example, weights, length: tokens.size };
  });
  return { documents, examples, documentFrequency, vocabulary: documentFrequency.size, byGraph };
}

/** Normalized text, for the one comparison that must not depend on spacing or case. */
function normalize(question: string): string {
  return tokensOf(question).join(' ');
}

/**
 * The k nearest questions on the same graph.
 *
 * Score: the sum of the inverse document frequencies the question and the example share, over the
 * square root of the example's length. The normalization is there because a long question shares
 * more words with everything, and without it the retriever would always return the longest
 * examples — a bias that would look like a ranking until someone read the three it picked.
 */
export function retrieve(
  index: ExemplarIndex,
  graph: string,
  question: string,
  k: number = DEFAULT_EXEMPLARS,
  options: { readonly crossSchema?: boolean } = {},
): Exemplar[] {
  if (!Number.isInteger(k) || k < 1) throw new Error('k must be a positive integer');
  const asked = new Set(tokensOf(question));
  if (asked.size === 0) return [];
  const normalized = normalize(question);
  const scored: { readonly example: Exemplar; readonly score: number }[] = [];
  for (const document of index.documents) {
    // Same graph unless the caller has a way to make another graph's names harmless. The mask is
    // that way: `eval/graph/mask.ts` renames every label, type, property and literal, so what
    // crosses the schema boundary is the construction and not the vocabulary.
    if (!options.crossSchema && document.example.graph !== graph) continue;
    if (normalize(document.example.question) === normalized) continue;
    let overlap = 0;
    for (const [token, weight] of document.weights) if (asked.has(token)) overlap += weight;
    if (overlap === 0) continue;
    scored.push({ example: document.example, score: overlap / Math.sqrt(document.length) });
  }
  // Id as the tiebreak rather than input order: a rebuilt index must not reshuffle a prompt, or two
  // runs of the same arm would differ in bytes for a reason nobody wrote down.
  scored.sort((left, right) => right.score - left.score || (left.example.qid < right.example.qid ? -1 : 1));
  return scored.slice(0, k).map((entry) => entry.example);
}

/** What a dispatch prints: how big the index is, and how it is spread over the graphs. */
export function describeIndex(index: ExemplarIndex): string[] {
  const graphs = [...index.byGraph.entries()]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([graph, count]) => `${graph} ${count}`)
    .join(', ');
  return [
    `exemplars: ${index.examples.length} examples over ${index.byGraph.size} graph(s) (${graphs}), `
      + `${index.vocabulary} distinct words`,
  ];
}

/** The corpus this module reads, as the workflow passes it. */
export function loadTrain(path: string): ExemplarIndex {
  return buildIndex(parseTrain(JSON.parse(readFileSync(path, 'utf8')) as unknown));
}
