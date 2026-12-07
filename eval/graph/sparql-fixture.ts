/**
 * The Text2Sparql fixture: a DBpedia-shaped graph over one namespace, in N-Triples.
 *
 * ## Why a fixture and not the endpoint
 *
 * The point of the SPARQL reading is *execution agreement* — the generated query and the human
 * query are both run, and their results compared. That requires a knowledge base this repository
 * can run, and DBpedia is not one: a QALD question's gold query is written against a live endpoint
 * with four hundred million triples, so a local store cannot answer it and a remote one cannot be
 * part of a reproducible dispatch.
 *
 * So the shape of the data is DBpedia's (a `director` from a film to a person, a `birthPlace` from
 * a person to a city, a `country` from a city to a country, `releaseYear` and `population` as
 * integers) and the extent is sixteen films. A question that asks for a film by name, a director
 * by birthplace and an actor by country is a question of the same *form* as the published set; what
 * it is not is the published set. No number here is comparable to a QALD leaderboard row, for the
 * same reason the Cypher corpus's numbers are not comparable to the Kuzu study's: the knowledge
 * base differs, and execution agreement is a property of the pair (query, data).
 *
 * ## Why the data is derived rather than typed
 *
 * Cities, countries and persons are declared once as tables and the triples are generated from
 * them. The alternative — a hundred and eighty hand-written lines — has exactly one failure mode
 * that matters and no way to catch it: a city whose `country` triple names a country that the
 * country table spells differently, which produces a fixture that loads, answers, and silently
 * loses rows from every join that crosses the typo. Derived data cannot disagree with itself.
 */
import type { OntologyEntity, OntologyPredicate } from '@agentix-e/nl2charts-spec';

export const EX = 'http://ex/';

/** The predicates the fixture uses, which is also the ontology a generator may draw from. */
export const SPARQL_PREDICATES = [
  'name',
  'director',
  'starring',
  'genre',
  'releaseYear',
  'award',
  'birthPlace',
  'country',
  'population',
] as const;

export type SparqlPredicate = (typeof SPARQL_PREDICATES)[number];

/** The RDF type IRI: `a` in a SPARQL query, spelled out where the data is written. */
export const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

/**
 * The classes the fixture's individuals belong to.
 *
 * A DBpedia-shaped graph without class assertions is not DBpedia-shaped: "how many films are in
 * the knowledge base" is the most ordinary question in the published sets, and it has no constant
 * to match — it needs `?f a <http://ex/Film>`. Until round 292 the ontology contract had a
 * `classes` field that every caller left empty, so a generator could not express the question and
 * the one measurement that asked it answered about *every* named individual instead: 60 where the
 * human said 16, and nothing in the prompt that could tell it apart.
 */
export const SPARQL_CLASSES = ['Film', 'Person', 'City', 'Country'] as const;

interface City {
  readonly label: string;
  readonly country: string;
  readonly population?: number;
}

/** Cities the fixture's people were born in, and the three whose population a question asks for. */
const CITIES: Readonly<Record<string, City>> = {
  London: { label: 'London', country: 'UK', population: 8982000 },
  Reading: { label: 'Reading', country: 'UK' },
  SouthShields: { label: 'South Shields', country: 'UK' },
  Godalming: { label: 'Godalming', country: 'UK' },
  Kapuskasing: { label: 'Kapuskasing', country: 'Canada' },
  LosAngeles: { label: 'Los Angeles', country: 'USA' },
  NewYork: { label: 'New York City', country: 'USA' },
  Chicago: { label: 'Chicago', country: 'USA' },
  Wareham: { label: 'Wareham', country: 'USA' },
  Boston: { label: 'Boston', country: 'USA' },
  Uvalde: { label: 'Uvalde', country: 'USA' },
  Xian: { label: "Xi'an", country: 'China', population: 12950000 },
  Beijing: { label: 'Beijing', country: 'China', population: 21540000 },
  Shenyang: { label: 'Shenyang', country: 'China' },
  Daegu: { label: 'Daegu', country: 'SouthKorea' },
  Gimcheon: { label: 'Gimcheon', country: 'SouthKorea' },
  Gosford: { label: 'Gosford', country: 'Australia' },
  Thal: { label: 'Thal', country: 'Austria' },
};

const COUNTRIES: Readonly<Record<string, string>> = {
  UK: 'United Kingdom',
  USA: 'United States',
  China: 'China',
  SouthKorea: 'South Korea',
  Canada: 'Canada',
  Australia: 'Australia',
  Austria: 'Austria',
};

interface Person {
  readonly id: string;
  readonly name: string;
  readonly city: keyof typeof CITIES;
}

const PERSONS: readonly Person[] = [
  { id: 'person_Nolan', name: 'Christopher Nolan', city: 'London' },
  { id: 'person_Cameron', name: 'James Cameron', city: 'Kapuskasing' },
  { id: 'person_Scott', name: 'Ridley Scott', city: 'SouthShields' },
  { id: 'person_Zhang', name: 'Zhang Yimou', city: 'Xian' },
  { id: 'person_Bong', name: 'Bong Joon-ho', city: 'Daegu' },
  { id: 'person_DiCaprio', name: 'Leonardo DiCaprio', city: 'LosAngeles' },
  { id: 'person_Winslet', name: 'Kate Winslet', city: 'Reading' },
  { id: 'person_Weaver', name: 'Sigourney Weaver', city: 'NewYork' },
  { id: 'person_Ford', name: 'Harrison Ford', city: 'Chicago' },
  { id: 'person_GongLi', name: 'Gong Li', city: 'Shenyang' },
  { id: 'person_Song', name: 'Song Kang-ho', city: 'Gimcheon' },
  { id: 'person_JetLi', name: 'Jet Li', city: 'Beijing' },
  { id: 'person_McConaughey', name: 'Matthew McConaughey', city: 'Uvalde' },
  { id: 'person_Pearce', name: 'Guy Pearce', city: 'Godalming' },
  { id: 'person_Hardy', name: 'Tom Hardy', city: 'London' },
  { id: 'person_Worthington', name: 'Sam Worthington', city: 'Gosford' },
  { id: 'person_Schwarzenegger', name: 'Arnold Schwarzenegger', city: 'Thal' },
  { id: 'person_Davis', name: 'Geena Davis', city: 'Wareham' },
  { id: 'person_Evans', name: 'Chris Evans', city: 'Boston' },
];

interface Film {
  readonly id: string;
  readonly name: string;
  readonly director: string;
  readonly starring: readonly string[];
  readonly genre: string;
  readonly releaseYear: number;
  readonly award?: string;
}

/**
 * Sixteen films by five directors, chosen so that every join in the corpus crosses a real fork:
 * two directors share a country, two actors share a country, and one film is co-directed by
 * nobody — so a generated query that joins two directors finds the empty set honestly.
 */
const FILMS: readonly Film[] = [
  { id: 'film_Inception', name: 'Inception', director: 'person_Nolan', starring: ['person_DiCaprio'], genre: 'science fiction film', releaseYear: 2010 },
  { id: 'film_Interstellar', name: 'Interstellar', director: 'person_Nolan', starring: ['person_McConaughey'], genre: 'science fiction film', releaseYear: 2014 },
  { id: 'film_Memento', name: 'Memento', director: 'person_Nolan', starring: ['person_Pearce'], genre: 'thriller film', releaseYear: 2000 },
  { id: 'film_Dunkirk', name: 'Dunkirk', director: 'person_Nolan', starring: ['person_Hardy'], genre: 'war film', releaseYear: 2017 },
  { id: 'film_Titanic', name: 'Titanic', director: 'person_Cameron', starring: ['person_DiCaprio', 'person_Winslet'], genre: 'romance film', releaseYear: 1997, award: 'Academy Award for Best Picture' },
  { id: 'film_Avatar', name: 'Avatar', director: 'person_Cameron', starring: ['person_Worthington'], genre: 'science fiction film', releaseYear: 2009 },
  { id: 'film_Terminator', name: 'The Terminator', director: 'person_Cameron', starring: ['person_Schwarzenegger'], genre: 'science fiction film', releaseYear: 1984 },
  { id: 'film_Alien', name: 'Alien', director: 'person_Scott', starring: ['person_Weaver'], genre: 'science fiction horror film', releaseYear: 1979 },
  { id: 'film_BladeRunner', name: 'Blade Runner', director: 'person_Scott', starring: ['person_Ford'], genre: 'science fiction film', releaseYear: 1982 },
  { id: 'film_Thelma', name: 'Thelma & Louise', director: 'person_Scott', starring: ['person_Davis'], genre: 'road movie', releaseYear: 1991 },
  { id: 'film_Hero', name: 'Hero', director: 'person_Zhang', starring: ['person_JetLi'], genre: 'wuxia film', releaseYear: 2002 },
  { id: 'film_HouseOfFlyingDaggers', name: 'House of Flying Daggers', director: 'person_Zhang', starring: ['person_JetLi'], genre: 'wuxia film', releaseYear: 2004 },
  { id: 'film_RaiseRedLantern', name: 'Raise the Red Lantern', director: 'person_Zhang', starring: ['person_GongLi'], genre: 'drama film', releaseYear: 1991 },
  { id: 'film_Parasite', name: 'Parasite', director: 'person_Bong', starring: ['person_Song'], genre: 'black comedy film', releaseYear: 2019, award: "Palme d'Or" },
  { id: 'film_MemoriesOfMurder', name: 'Memories of Murder', director: 'person_Bong', starring: ['person_Song'], genre: 'crime film', releaseYear: 2003 },
  { id: 'film_Snowpiercer', name: 'Snowpiercer', director: 'person_Bong', starring: ['person_Song', 'person_Evans'], genre: 'science fiction film', releaseYear: 2013 },
];

/** One N-Triples line: subject and predicate as local names, object already spelled. */
function line(subject: string, predicate: SparqlPredicate, object: string): string {
  return `<${EX}${subject}> <${EX}${predicate}> ${object} .`;
}

/** An individual's class assertion, which is a triple like any other and the only one with an `a`. */
function typeLine(subject: string, className: (typeof SPARQL_CLASSES)[number]): string {
  return `<${EX}${subject}> <${RDF_TYPE}> <${EX}${className}> .`;
}

function iri(local: string): string {
  return `<${EX}${local}>`;
}

function literal(text: string): string {
  return `"${text}"@en`;
}

/**
 * A number, spelled the way N-Triples requires.
 *
 * Turtle lets a bare `2010` be an integer; N-Triples does not — the grammar admits an IRI, a blank
 * node or a literal, and a bare number is none of the three. The store rejected the fixture on the
 * first line that carried one, which is the good failure: an untyped number in a fixture that
 * loads would have made `FILTER(?year > 2000)` a comparison of two different types.
 */
function integer(value: number): string {
  return `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
}

function buildFixture(): readonly string[] {
  const lines: string[] = [];
  for (const [key, country] of Object.entries(COUNTRIES)) {
    lines.push(line(`country_${key}`, 'name', literal(country)));
    lines.push(typeLine(`country_${key}`, 'Country'));
  }
  for (const [key, city] of Object.entries(CITIES)) {
    lines.push(line(`place_${key}`, 'name', literal(city.label)));
    lines.push(typeLine(`place_${key}`, 'City'));
    lines.push(line(`place_${key}`, 'country', iri(`country_${city.country}`)));
    if (city.population !== undefined) lines.push(line(`place_${key}`, 'population', integer(city.population)));
  }
  for (const person of PERSONS) {
    lines.push(line(person.id, 'name', literal(person.name)));
    lines.push(typeLine(person.id, 'Person'));
    lines.push(line(person.id, 'birthPlace', iri(`place_${person.city}`)));
  }
  for (const film of FILMS) {
    lines.push(line(film.id, 'name', literal(film.name)));
    lines.push(typeLine(film.id, 'Film'));
    lines.push(line(film.id, 'director', iri(film.director)));
    lines.push(line(film.id, 'genre', literal(film.genre)));
    lines.push(line(film.id, 'releaseYear', integer(film.releaseYear)));
    for (const actor of film.starring) lines.push(line(film.id, 'starring', iri(actor)));
    if (film.award !== undefined) lines.push(line(film.id, 'award', literal(film.award)));
  }
  return lines;
}

export const SPARQL_FIXTURE: readonly string[] = buildFixture();

/**
 * Every individual in the fixture, with the label a question would use for it.
 *
 * Derived from the same tables the triples are, so the vocabulary a prompt carries cannot drift
 * from the vocabulary the store holds. This is the whole of what the first SPARQL reading was
 * missing: twenty questions were asked of a prompt that listed nine predicates and no individuals,
 * and the five that named a film were refused as empty results because the IRI for that film was
 * nowhere in the prompt and is not derivable from the word.
 */
function buildEntities(): readonly OntologyEntity[] {
  const entities: OntologyEntity[] = [];
  for (const [key, label] of Object.entries(COUNTRIES)) entities.push({ iri: `${EX}country_${key}`, label });
  for (const [key, city] of Object.entries(CITIES)) entities.push({ iri: `${EX}place_${key}`, label: city.label });
  for (const person of PERSONS) entities.push({ iri: `${EX}${person.id}`, label: person.name });
  for (const film of FILMS) entities.push({ iri: `${EX}${film.id}`, label: film.name });
  return entities;
}

export const SPARQL_ENTITIES: readonly OntologyEntity[] = buildEntities();

/** The class IRIs, in the order the ontology declares them. */
export const SPARQL_CLASS_IRIS: readonly string[] = SPARQL_CLASSES.map((className) => `${EX}${className}`);

/** The predicate IRIs, in the order the ontology declares them. */
export const SPARQL_PREDICATE_IRIS: readonly string[] = SPARQL_PREDICATES.map((predicate) => `${EX}${predicate}`);

/**
 * One triple, as the fixture writes it: a subject, a predicate, and an IRI or a literal.
 *
 * The literal branch allows a language tag or a datatype, because the fixture writes `"Glasgow"@en`
 * and `"2010"^^<…integer>`. A pattern that only accepted a bare literal matched none of those
 * lines, which is how the first version of this derivation reported no range for every predicate
 * whose object is a string.
 */
const TRIPLE = /^<([^>]+)> <([^>]+)> (?:<([^>]+)>|"[^"]*"(?:@[A-Za-z-]+|\^\^<[^>]+>)?) \.$/u;

/** The local name of an IRI: `http://ex/Person` is `Person`. */
function localName(iri: string): string {
  return iri.startsWith(EX) ? iri.slice(EX.length) : iri;
}

/** Every predicate the schema declares, with the classes it runs between. */
function addOnce(into: Map<string, Set<string>>, key: string, value: string): void {
  const seen = into.get(key);
  if (seen === undefined) into.set(key, new Set([value]));
  else seen.add(value);
}

/**
 * The predicates with the classes they run between, read off a set of N-Triples.
 *
 * A predicate name does not say what it connects, and the reading of the twenty questions showed
 * what that costs: asked which films were directed by people born in the United Kingdom, the model
 * wrote `?director <birthPlace> <country_UK>` — a person's birth place is a city, and the country
 * is one hop further. The query ran, returned nothing, and the arm was scored as a wrong answer.
 * The store knows the shapes; this is that knowledge in the form a prompt can carry.
 *
 * Derived rather than declared, because a hand-written range table is a second copy of the data
 * and the two drift: `birthPlace` would still claim `City` after a person was added in a village.
 * The class of each individual comes from its `rdf:type` triple, so the ranges cannot disagree
 * with the triples they describe. A line the pattern does not match is skipped rather than
 * guessed at: this reads a store, and a store may hold a form this function does not know.
 *
 * Exported because it is the whole of the derivation and a test can hand it three lines that the
 * fixture happens not to contain — an untyped subject, a literal, an IRI — where a fixture-driven
 * test can only ever exercise the shapes the fixture uses.
 */
export function predicateSchemaOf(triples: readonly string[]): readonly OntologyPredicate[] {
  const classOf = new Map<string, string>();
  for (const line of triples) {
    const match = TRIPLE.exec(line);
    if (match !== null && match[2] === RDF_TYPE) classOf.set(match[1] as string, localName(match[3] as string));
  }
  const from = new Map<string, Set<string>>();
  const to = new Map<string, Set<string>>();
  for (const line of triples) {
    const match = TRIPLE.exec(line);
    if (match === null || match[2] === RDF_TYPE) continue;
    const predicate = localName(match[2] as string);
    // An untyped subject still declares that the predicate is used; it just cannot say by what.
    const subjectClass = classOf.get(match[1] as string);
    if (subjectClass !== undefined) addOnce(from, predicate, subjectClass);
    const objectClass = match[3] === undefined ? undefined : classOf.get(match[3]);
    if (objectClass !== undefined) addOnce(to, predicate, objectClass);
  }
  return SPARQL_PREDICATES.map((predicate) => ({
    name: `${EX}${predicate}`,
    numeric: predicate === 'releaseYear' || predicate === 'population',
    ...(from.has(predicate) ? { from: [...(from.get(predicate) as Set<string>)].sort() } : {}),
    ...(to.has(predicate) ? { to: [...(to.get(predicate) as Set<string>)].sort() } : {}),
  }));
}

export const SPARQL_PREDICATE_SCHEMA: readonly OntologyPredicate[] = predicateSchemaOf(SPARQL_FIXTURE);
