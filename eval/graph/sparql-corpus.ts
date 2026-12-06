/**
 * The Text2Sparql corpus: twenty questions in the QALD idiom, over the repository's own graph.
 *
 * ## What this set is, and what it is not
 *
 * QALD-9 is the reference human-annotated set for SPARQL question answering. Its questions are
 * written against DBpedia, so its gold queries are only meaningful against an endpoint holding
 * DBpedia — which means they cannot be *executed* here, and execution agreement is the only measure
 * this repository trusts (a similarity score rewards a query that looks like the annotation and
 * returns a different answer, which is the defect the measure exists to find).
 *
 * So the twenty questions are written in the published set's idiom — a named entity, one relation,
 * a count, a yes/no, a path — over the same relation *shapes* (`director`, `starring`, `birthPlace`,
 * `country`, `releaseYear`, `population`), against the fixture this repository carries. The form of
 * the question is QALD's; the knowledge base is not, and a number produced here is not comparable
 * to a published QALD row. That sentence is the honest limit of the reading.
 *
 * ## One convention held across every question
 *
 * When a question asks *who* or *which*, the answer is a **name**, not a node identifier: the gold
 * query joins to `name` and projects the label. A person's IRI is not an answer to "who directed
 * Inception" — it is the thing the answer is about. Every entity-returning query below follows
 * that, so a generator that projects `?person` instead of `?name` produces a disagreement, which is
 * correct: it answered a different question from the one asked.
 *
 * ## Known strictness
 *
 * Rows are compared as a multiset, so a generated `SELECT ?name` without `DISTINCT` where the gold
 * has one reports duplicates and fails. That is strict on purpose — "the films Nolan directed" is a
 * set of films, and a result listing Titanic twice is a different answer — but it is a strictness a
 * reader should know is being applied, not an accident of the comparison.
 */
import type { GraphBenchCategory } from './corpus.js';

export interface SparqlBenchCase {
  readonly id: string;
  readonly category: GraphBenchCategory;
  readonly question: string;
  /** The human query, written against this fixture only. */
  readonly gold: string;
  /** True for the yes/no questions, whose answer is a truth value rather than a row set. */
  readonly yesNo?: boolean;
  /** Where the question's shape comes from. */
  readonly source: string;
}

const IDIOM = 'QALD-9 idiom (question form), self-contained fixture — not the published set';
const EX = 'http://ex/';

/** One full IRI, spelled once so a typo in the corpus is a type error rather than an empty result. */
function iri(local: string): string {
  return `<${EX}${local}>`;
}

function predicate(local: string): string {
  return `<${EX}${local}>`;
}

export const SPARQL_BENCH_CASES: readonly SparqlBenchCase[] = [
  {
    id: 'exact-inception-year',
    category: 'exact',
    question: 'What year was the film Inception released?',
    gold: `SELECT ?year WHERE { ${iri('film_Inception')} ${predicate('releaseYear')} ?year }`,
    source: `${IDIOM} — a value on a named entity`,
  },
  {
    id: 'exact-beijing-population',
    category: 'exact',
    question: 'What is the population of Beijing?',
    gold: `SELECT ?population WHERE { ${iri('place_Beijing')} ${predicate('population')} ?population }`,
    source: `${IDIOM} — a measurement on a named entity`,
  },
  {
    id: 'exact-parasite-award',
    category: 'exact',
    question: 'Which award did Parasite win?',
    gold: `SELECT ?award WHERE { ${iri('film_Parasite')} ${predicate('award')} ?award }`,
    source: `${IDIOM} — an attribute with a non-unique value`,
  },
  {
    id: 'exact-alien-genre',
    category: 'exact',
    question: 'What genre is Alien?',
    gold: `SELECT ?genre WHERE { ${iri('film_Alien')} ${predicate('genre')} ?genre }`,
    source: `${IDIOM} — a classification`,
  },
  {
    id: 'exact-bladerunner-year',
    category: 'exact',
    question: 'When was Blade Runner released?',
    gold: `SELECT ?year WHERE { ${iri('film_BladeRunner')} ${predicate('releaseYear')} ?year }`,
    source: `${IDIOM} — the same shape as the first, asked differently`,
  },
  {
    id: 'count-nolan-films',
    category: 'aggregation',
    question: 'How many films did Christopher Nolan direct?',
    gold:
      `SELECT (COUNT(?film) AS ?count) WHERE { ?film ${predicate('director')} ${iri('person_Nolan')} }`,
    source: `${IDIOM} — count over a fixed object`,
  },
  {
    id: 'count-all-films',
    category: 'aggregation',
    question: 'How many films are in the knowledge base?',
    // The class assertion, not a proxy. Until the fixture carried `rdf:type` this question was
    // asked with `?film releaseYear ?year` — every film happens to have a release year, so the
    // count matched by accident, and the model's answer (every named individual: 60) was a
    // disagreement that said more about the vocabulary than about the model.
    gold: `SELECT (COUNT(?film) AS ?count) WHERE { ?film a ${iri('Film')} }`,
    source: `${IDIOM} — count a class, with no restriction`,
  },
  {
    id: 'count-uk-born',
    category: 'aggregation',
    question: 'How many people were born in the United Kingdom?',
    gold:
      `SELECT (COUNT(?person) AS ?count) WHERE { ?person ${predicate('birthPlace')} ?place . ` +
      `?place ${predicate('country')} ${iri('country_UK')} }`,
    source: `${IDIOM} — count over a path`,
  },
  {
    id: 'sum-china-population',
    category: 'aggregation',
    question: 'What is the total population of the cities in China?',
    gold:
      `SELECT (SUM(?population) AS ?total) WHERE { ?city ${predicate('country')} ${iri('country_China')} . ` +
      `?city ${predicate('population')} ?population }`,
    source: `${IDIOM} — sum over a path, with a partial join`,
  },
  {
    id: 'count-zhang-after-2000',
    category: 'aggregation',
    question: 'How many films did Zhang Yimou direct after 2000?',
    gold:
      `SELECT (COUNT(?film) AS ?count) WHERE { ?film ${predicate('director')} ${iri('person_Zhang')} . ` +
      `?film ${predicate('releaseYear')} ?year . FILTER(?year > 2000) }`,
    source: `${IDIOM} — count with a temporal filter`,
  },
  {
    id: 'bool-bong-directed-snowpiercer',
    yesNo: true,
    category: 'boolean',
    question: 'Did Bong Joon-ho direct Snowpiercer?',
    gold: `ASK { ${iri('film_Snowpiercer')} ${predicate('director')} ${iri('person_Bong')} }`,
    source: `${IDIOM} — positive control`,
  },
  {
    id: 'bool-alien-after-1980',
    yesNo: true,
    category: 'boolean',
    question: 'Was Alien released after 1980?',
    gold: `ASK { ${iri('film_Alien')} ${predicate('releaseYear')} ?year . FILTER(?year > 1980) }`,
    source: `${IDIOM} — negative control: the film exists, the comparison does not hold`,
  },
  {
    id: 'bool-scott-directed-bladerunner',
    yesNo: true,
    category: 'boolean',
    question: 'Is Ridley Scott the director of Blade Runner?',
    gold: `ASK { ${iri('film_BladeRunner')} ${predicate('director')} ${iri('person_Scott')} }`,
    source: `${IDIOM} — the relation read from the other direction`,
  },
  {
    id: 'bool-dicaprio-in-memento',
    yesNo: true,
    category: 'boolean',
    question: 'Did Leonardo DiCaprio star in Memento?',
    gold: `ASK { ${iri('film_Memento')} ${predicate('starring')} ${iri('person_DiCaprio')} }`,
    source: `${IDIOM} — negative control: a real actor and a real film, no edge between them`,
  },
  {
    id: 'bool-nolan-directed-both',
    yesNo: true,
    category: 'boolean',
    question: 'Did Christopher Nolan direct both Inception and Interstellar?',
    gold:
      `ASK { ${iri('film_Inception')} ${predicate('director')} ${iri('person_Nolan')} . ` +
      `${iri('film_Interstellar')} ${predicate('director')} ${iri('person_Nolan')} }`,
    source: `${IDIOM} — a conjunction, which needs two patterns to answer`,
  },
  {
    id: 'hop-uk-born-directors-films',
    category: 'multi-hop',
    question: 'Which films were directed by people born in the United Kingdom?',
    gold:
      `SELECT ?filmName WHERE { ?film ${predicate('director')} ?director . ` +
      `?director ${predicate('birthPlace')} ?place . ?place ${predicate('country')} ${iri('country_UK')} . ` +
      `?film ${predicate('name')} ?filmName }`,
    source: `${IDIOM} — film to director to birthplace to country`,
  },
  {
    id: 'hop-nolan-cast',
    category: 'multi-hop',
    question: 'Who starred in films directed by Christopher Nolan?',
    gold:
      `SELECT DISTINCT ?actorName WHERE { ?film ${predicate('director')} ${iri('person_Nolan')} . ` +
      `?film ${predicate('starring')} ?actor . ?actor ${predicate('name')} ?actorName }`,
    source: `${IDIOM} — director to film to cast`,
  },
  {
    id: 'hop-same-country-as-bong',
    category: 'multi-hop',
    question: 'Which actors were born in the same country as the director of Parasite?',
    gold:
      `SELECT DISTINCT ?actorName WHERE { ${iri('film_Parasite')} ${predicate('director')} ?director . ` +
      `?director ${predicate('birthPlace')} ?directorPlace . ?directorPlace ${predicate('country')} ?country . ` +
      `?actor ${predicate('birthPlace')} ?actorPlace . ?actorPlace ${predicate('country')} ?country . ` +
      `?actor ${predicate('name')} ?actorName . FILTER(?actor != ?director) }`,
    source: `${IDIOM} — a shared variable is the whole question`,
  },
  {
    id: 'hop-dicaprio-directors',
    category: 'multi-hop',
    question: 'Which directors have worked with Leonardo DiCaprio?',
    gold:
      `SELECT DISTINCT ?directorName WHERE { ?film ${predicate('starring')} ${iri('person_DiCaprio')} . ` +
      `?film ${predicate('director')} ?director . ?director ${predicate('name')} ?directorName }`,
    source: `${IDIOM} — typed as a person in the question, a path in the data`,
  },
  {
    id: 'hop-china-born-cast-films',
    category: 'multi-hop',
    question: 'Which films star an actor born in China?',
    gold:
      `SELECT DISTINCT ?filmName WHERE { ?film ${predicate('starring')} ?actor . ` +
      `?actor ${predicate('birthPlace')} ?place . ?place ${predicate('country')} ${iri('country_China')} . ` +
      `?film ${predicate('name')} ?filmName }`,
    source: `${IDIOM} — film to cast to birthplace to country`,
  },
];
