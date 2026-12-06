/**
 * Schema pruning: the prompt carries the part of the vocabulary the question is about.
 *
 * ## Why this exists
 *
 * The Kuzu Text2Cypher study's best configurations all prune the schema before asking, and the
 * published QALD pipelines do the same for an endpoint whose ontology is larger than any prompt.
 * A full schema is not a neutral default: it costs tokens on every question and it offers the
 * model more ways to be wrong. On the SPARQL fixture here the full prompt is 3.3 kB of which
 * 2.4 kB is sixty individuals that a question names at most three of.
 *
 * ## Why an ontology and not a graph
 *
 * The first version pruned both, and the corpus said no. Take the first LDBC question: "What are
 * the names of people who live in **Glasgow**, and are interested in the tag **Napoleon**?" The
 * query it is answered by needs `Place`. The question contains no word from `Place` — not the
 * label, not one of its columns — because the thing it names is a *value*, and a Cypher schema
 * does not carry values. A lexical rule therefore drops the one table the answer needs, and the
 * arm's score falls by an amount that looks like the model getting worse.
 *
 * An ontology does not have this problem: its individuals are in the schema with the labels a
 * question uses, so "Glasgow" can be matched to `place_Glasgow` and "Beijing" to `place_Beijing`.
 * The asymmetry is a fact about what the two schemas describe, so pruning is offered where it is
 * sound and refused where it is not. A graph schema is returned unchanged.
 *
 * ## What is pruned, and what is not
 *
 * Individuals, and only individuals. Predicates are all kept, because a question that never says
 * "director" still needs `<http://ex/director>`, and nine predicate lines cost less than the
 * refusal that pruning them would cause. Classes are all kept for the same reason, one step
 * further out: "how many films" names no individual and needs a class.
 *
 * ## The two rules that make it safe
 *
 * 1. **A degenerate prune returns the original.** If no individual matches, the question is about
 *    vocabulary this module did not recognize, and the whole schema is the only honest prompt.
 *    Pruning to nothing would be strictly worse than not pruning at all.
 * 2. **Pruning may only remove words, never invent them.** Every word in a pruned prompt is a word
 *    in the schema, so a model writing a query from it is still writing about the store.
 *
 * The test that keeps this honest is in `test/graph-prune-bench.test.ts`: for every question in
 * the SPARQL corpus, the pruned prompt must still contain every IRI the human query uses.
 */
import type { GraphSchema, OntologySchema } from '@agentix-e/nl2charts-spec';

/** Words that carry no vocabulary. Kept short: a stopword list is a liability, not an asset. */
const STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'about', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'by', 'did', 'do', 'does',
  'for', 'from', 'has', 'have', 'how', 'in', 'is', 'it', 'its', 'many', 'more', 'most', 'of', 'on',
  'or', 'over', 'than', 'that', 'the', 'their', 'there', 'these', 'this', 'those', 'to', 'was',
  'were', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'with',
]);

/**
 * The words of a question, lowercased.
 *
 * No stemming, deliberately. Matching generates the forms of a schema word instead (see
 * `namesPart`), so the question and the vocabulary are compared in one direction and an irregular
 * plural cannot make both sides wrong in the same way.
 */
export function questionTokens(question: string): ReadonlySet<string> {
  const words = question.toLowerCase().split(/[^a-z0-9]+/u);
  return new Set(words.filter((word) => word.length > 1 && !STOPWORDS.has(word)));
}

/**
 * The parts of a schema word: `releaseYear` is `release` and `year`, `Christopher Nolan` is two
 * names, `Tagclass` is one.
 *
 * Camel case is split because a caller's schema is written that way and a question is not: a
 * vocabulary test that only knew `releaseYear` would miss "release year", which is how a person
 * says it.
 */
export function nameParts(word: string): readonly string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((part) => part.length > 1);
}

/** Whether a question contains `part`, tolerating a regular English plural of it. */
function namesPart(tokens: ReadonlySet<string>, part: string): boolean {
  if (tokens.has(part)) return true;
  if (tokens.has(`${part}s`) || tokens.has(`${part}es`)) return true;
  // `city` → `cities`, and the reverse direction a question actually uses: "cities" is in the
  // tokens, the schema says `City`, and without this line the most ordinary question misses.
  return part.endsWith('y') && tokens.has(`${part.slice(0, -1)}ies`);
}

/** Whether any part of a schema word is a word of the question. */
export function names(tokens: ReadonlySet<string>, word: string): boolean {
  return nameParts(word).some((part) => namesPart(tokens, part));
}

/** The local name of an IRI, which is the half that carries the word: `film_Snowpiercer`. */
function stemOf(iri: string): string {
  const slash = iri.lastIndexOf('/');
  return slash === -1 ? iri : iri.slice(slash + 1);
}

/**
 * Whether a question names an IRI's stem, requiring *every* part of it.
 *
 * Not the label rule, and the difference is measured: `film_` is a part of every film's stem, so
 * "which film won the Palme d'Or" would keep all sixteen films if one matching part were enough —
 * a pruning rule that keeps everything when the question says the category name, which is most
 * questions. A stem is a namespace prefix plus a name, and only the whole of it identifies one.
 */
function namesStem(tokens: ReadonlySet<string>, iri: string): boolean {
  const parts = nameParts(stemOf(iri));
  return parts.length > 0 && parts.every((part) => namesPart(tokens, part));
}

function pruneOntology(schema: OntologySchema, tokens: ReadonlySet<string>): OntologySchema {
  const entities = schema.entities ?? [];
  if (entities.length === 0) return schema;
  const kept = entities.filter((entity) => names(tokens, entity.label) || namesStem(tokens, entity.iri));
  // Unchanged keeps the caller's object rather than an equal copy, so "was anything pruned" is
  // answerable by identity — the same contract the degenerate case below relies on.
  if (kept.length === 0 || kept.length === entities.length) return schema;
  return { ...schema, entities: kept };
}

/**
 * The schema a prompt for `question` should carry.
 *
 * Returns the argument itself when nothing was pruned — and for a graph schema always, for the
 * reason in this module's header. A caller can therefore tell "no pruning happened" from "pruning
 * was a no-op" without comparing deep structures.
 */
export function pruneSchema(schema: GraphSchema | OntologySchema, question: string): GraphSchema | OntologySchema {
  if (!('predicates' in schema)) return schema;
  return pruneOntology(schema, questionTokens(question));
}
