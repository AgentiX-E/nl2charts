/**
 * A second graph, in a second domain, with a second vocabulary.
 *
 * `fixture.ts` carries one schema — LDBC's social network — and one corpus written against it. A
 * reading over one schema answers "does the generator work on the graph it was tuned against",
 * which is not the claim the generator makes: its rules read every label, property and relationship
 * from the schema they are handed, and a schema it has never seen is the only way to test that.
 * CypherBench makes the same point by publishing seven graphs; the reason is not breadth, it is
 * that a single graph cannot separate a rule from a habit.
 *
 * So this file is the second point. It is a small cinema graph whose vocabulary shares nothing with
 * LDBC's: `Film`, `Director`, `Studio`, `Actor`, `Country`, relationships written in the direction
 * the sentences go (`(a:Actor)-[:actedIn]->(f:Film)` rather than LDBC's reversed authorship edges),
 * and two structural differences that a schema-specific habit would trip on:
 *
 * 1. **A relationship type with two endpoint pairs.** `bornIn` runs from an `Actor` and from a
 *    `Director` to a `Country`. LDBC's fixture has one pair per type, so the adapter had never been
 *    asked to load a type with two — and could not: it emitted one `CREATE REL TABLE` per pair, and
 *    Kuzu refuses the second with "Table bornIn already exists". The graph is legal, the schema
 *    already described it correctly (`relationshipEnds` is a list), and only the loader disagreed.
 *    Found by building this fixture, fixed in `cypherSchema`.
 * 2. **Several measures per label, with the question's measure not first.** `Film` declares
 *    `budget` before `runtime`, so a rule that projects the first numeric property answers a
 *    question about runtime with budget. LDBC's `Post` made the same mistake possible; here it is
 *    unavoidable.
 *
 * The counts are this fixture's counts, not any published dataset's. What the corpus measures is
 * whether a generated query means the same thing as the human query — both are run here, and their
 * results are compared to each other. Every constant a question names is in the graph, and every
 * gold query is decidable: it returns rows, or it is a yes/no question whose answer is genuinely
 * "No". Both rules are the same ones `fixture.ts` states, and they are what make an empty answer
 * mean something.
 */
import type { CypherEngineOptions } from '@agentix-e/nl2charts-node/graph';

type Node = CypherEngineOptions['nodes'][number];
type Edge = CypherEngineOptions['edges'][number];

/** A node with one label and the properties the corpus reads. */
function node(id: string, label: string, props: Record<string, string | number | boolean>): Node {
  return { id, labels: [label], props };
}

const films: Node[] = [
  // `code` is the address the identifier property names; `budget` sits before `runtime` on purpose,
  // so "the first numeric property" and "the one the question named" are different columns.
  node('quiet_harbour', 'Film', { code: 101, title: 'The Quiet Harbour', budget: 42, runtime: 118, year: 1998 }),
  node('copper_sky', 'Film', { code: 102, title: 'Copper Sky', budget: 18, runtime: 96, year: 2007 }),
  node('night_ledger', 'Film', { code: 103, title: 'Night Ledger', budget: 75, runtime: 134, year: 2015 }),
  node('salt_road', 'Film', { code: 104, title: 'Salt Road', budget: 9, runtime: 88, year: 2021 }),
  node('iron_orchard', 'Film', { code: 105, title: 'Iron Orchard', budget: 55, runtime: 121, year: 1998 }),
];

const directors: Node[] = [
  // One non-numeric property, so the label has a single name and the rules may project it.
  node('mira_kestrel', 'Director', { code: 201, fullName: 'Mira Kestrel', birthYear: 1961 }),
  node('owen_ferris', 'Director', { code: 202, fullName: 'Owen Ferris', birthYear: 1978 }),
  node('priya_nadar', 'Director', { code: 203, fullName: 'Priya Nadar', birthYear: 1955 }),
];

const studios: Node[] = [
  // Two measures on one label: the table rule's precondition, and the series rule's ambiguity.
  node('halcyon', 'Studio', { code: 301, name: 'Halcyon Pictures', founded: 1934, employees: 1200 }),
  node('verdant', 'Studio', { code: 302, name: 'Verdant Films', founded: 2001, employees: 240 }),
  node('northlight', 'Studio', { code: 303, name: 'Northlight', founded: 1977, employees: 890 }),
];

const countries: Node[] = [
  node('iceland', 'Country', { code: 401, name: 'Iceland', population: 372 }),
  node('portugal', 'Country', { code: 402, name: 'Portugal', population: 10300 }),
  node('chile', 'Country', { code: 403, name: 'Chile', population: 19600 }),
];

const actors: Node[] = [
  node('nell_ardent', 'Actor', { code: 501, stageName: 'Nell Ardent', birthYear: 1980 }),
  node('tomas_vela', 'Actor', { code: 502, stageName: 'Tomas Vela', birthYear: 1972 }),
  node('hana_okada', 'Actor', { code: 503, stageName: 'Hana Okada', birthYear: 1990 }),
  node('ruth_calder', 'Actor', { code: 504, stageName: 'Ruth Calder', birthYear: 1968 }),
];

/** An edge: the adapter names its endpoints by the nodes' single label. */
function edge(from: string, type: string, to: string): Edge {
  return { from, to, type };
}

const edges: Edge[] = [
  // Who appears in what — the direction the sentence goes, not the direction LDBC stores it in.
  edge('nell_ardent', 'actedIn', 'quiet_harbour'),
  edge('tomas_vela', 'actedIn', 'quiet_harbour'),
  edge('hana_okada', 'actedIn', 'night_ledger'),
  edge('nell_ardent', 'actedIn', 'night_ledger'),
  edge('ruth_calder', 'actedIn', 'copper_sky'),
  edge('tomas_vela', 'actedIn', 'iron_orchard'),

  // Authorship of the film, and the studio that paid for it.
  edge('mira_kestrel', 'directed', 'quiet_harbour'),
  edge('mira_kestrel', 'directed', 'iron_orchard'),
  edge('owen_ferris', 'directed', 'night_ledger'),
  edge('priya_nadar', 'directed', 'copper_sky'),
  edge('quiet_harbour', 'producedBy', 'halcyon'),
  edge('copper_sky', 'producedBy', 'verdant'),
  edge('night_ledger', 'producedBy', 'halcyon'),
  edge('iron_orchard', 'producedBy', 'northlight'),

  // Where it was shot. `Salt Road` is the one film with no studio, and it is shot where a director
  // was born — which is what makes the last multi-hop question answerable rather than trivial.
  edge('quiet_harbour', 'filmedIn', 'iceland'),
  edge('night_ledger', 'filmedIn', 'portugal'),
  edge('iron_orchard', 'filmedIn', 'chile'),
  edge('salt_road', 'filmedIn', 'chile'),

  // `bornIn` runs between two different label pairs. This is the shape the loader could not build.
  edge('nell_ardent', 'bornIn', 'iceland'),
  edge('tomas_vela', 'bornIn', 'portugal'),
  edge('hana_okada', 'bornIn', 'chile'),
  edge('ruth_calder', 'bornIn', 'portugal'),
  edge('mira_kestrel', 'bornIn', 'chile'),

  // Narration, so a question can ask about a person by two different roles.
  edge('copper_sky', 'narratedBy', 'ruth_calder'),
  edge('salt_road', 'narratedBy', 'nell_ardent'),
];

export const CINEMA_FIXTURE: CypherEngineOptions = {
  nodes: [...films, ...directors, ...studios, ...countries, ...actors],
  edges,
  // Every label carries `code` as its address. Declaring it is what keeps "the column a question
  // addresses a row by" out of the columns a question answers with.
  identifierProperty: 'code',
};
