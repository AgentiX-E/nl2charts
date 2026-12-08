/**
 * The second corpus: twenty questions about the cinema graph, in the register the published ones
 * are written in.
 *
 * The first corpus (`corpus.ts`) is twenty questions a human wrote for LDBC's social network. Its
 * answers say what the generator does on one schema. They cannot say whether the generator reads a
 * schema or remembers one, because there is only one schema and it is the schema the rules were
 * developed against. This corpus is the control: same four categories, same counts, no vocabulary
 * in common, relationships stored in the direction the sentences go.
 *
 * ## The categories are matched one for one, the shapes are analogous
 *
 * | # | `corpus.ts` (LDBC-SNB) | here (cinema) |
 * |---|---|---|
 * | 1 | exact, one hop from a person to what they are interested in | exact, one hop from a director to their films |
 * | 2 | exact, filtered by a person, projected as an id | exact, filtered by a film, projected as a name |
 * | 3 | exact, a size predicate on a text column | exact, a threshold on a numeric column |
 * | 4 | exact, a constant on an organisation | exact, a constant on a studio |
 * | 5 | exact, two hops ending at a tag | exact, two hops ending at a country |
 * | 6-10 | aggregation: count, top-1 with a group, count over a join, sum over a join, an average through two hops | the same five |
 * | 11-15 | boolean: true-by-witness, false-by-empty, one of each shape | the same five |
 * | 16-20 | multi-hop: two and three hops, a top-1 over a join, a co-occurrence | the same five |
 *
 * Shape parity is at the level of the category, not the query: LDBC's first question joins two
 * patterns to two constants, while its cinema counterpart joins one. The claim this corpus can
 * support is therefore "the same kinds of question, on a schema the rules never saw", and not "the
 * same queries with new names". A per-question difficulty difference is inside the interval at
 * n = 20 and is stated rather than corrected: the reading is the first cross-schema point, not a
 * verdict on which schema is harder.
 *
 * ## What every gold has to satisfy
 *
 * The same two rules as the first corpus, because they are what make an empty answer mean
 * something: a row-shaped gold returns rows, and an empty gold is a yes/no question whose answer is
 * genuinely "No". Both are asserted by `test/graph-cinema.test.ts` by running them, not by
 * assertion in prose. A third rule is this file's own: nothing here is a spelling of an LDBC
 * question. `title` is not `name`, `stageName` is not `firstName`, `actedIn` is not `hasCreator`,
 * and no constant appears in both corpora.
 */
import type { CypherEngineOptions } from '@agentix-e/nl2charts-node/graph';
import { CINEMA_FIXTURE } from './fixture-cinema.js';

export type GraphBenchCategory = 'exact' | 'aggregation' | 'boolean' | 'multi-hop';

export interface GraphBenchCase {
  readonly id: string;
  readonly category: GraphBenchCategory;
  readonly question: string;
  /** The query a human would write, run against the fixture in `fixture-cinema.ts`. */
  readonly gold: string;
  /** True when the answer is a yes or a no, and the gold returns the witnesses of "yes". */
  readonly yesNo?: boolean;
  /** Where the question came from, so a reading can be traced without this file. */
  readonly source: string;
}

const HERE = 'written for this repository against the cinema fixture';

export const CINEMA_BENCH_CASES: readonly GraphBenchCase[] = [
  {
    id: 'exact-films-by-kestrel',
    category: 'exact',
    question: 'List the titles of the films directed by Mira Kestrel.',
    gold: "MATCH (d:Director)-[:directed]->(f:Film) WHERE d.fullName = 'Mira Kestrel' RETURN f.title",
    source: `${HERE} — category 1 (one hop to a name)`,
  },
  {
    id: 'exact-actors-of-night-ledger',
    category: 'exact',
    question: 'What are the stage names of the actors who acted in Night Ledger?',
    gold: "MATCH (a:Actor)-[:actedIn]->(f:Film) WHERE f.title = 'Night Ledger' RETURN a.stageName",
    source: `${HERE} — category 1 (one hop to a name, from the other end)`,
  },
  {
    id: 'exact-long-films',
    category: 'exact',
    question: 'Show the titles of the films whose runtime is greater than 100 minutes.',
    gold: 'MATCH (f:Film) WHERE f.runtime > 100 RETURN f.title',
    source: `${HERE} — category 1 (a threshold on a numeric column)`,
  },
  {
    id: 'exact-old-studios',
    category: 'exact',
    question: 'List the names of the studios founded before 1950.',
    gold: 'MATCH (s:Studio) WHERE s.founded < 1950 RETURN s.name',
    source: `${HERE} — category 1 (a threshold on a second numeric column of the same label)`,
  },
  {
    id: 'exact-halcyon-countries',
    category: 'exact',
    question: 'Which countries were the films produced by Halcyon Pictures filmed in?',
    gold:
      'MATCH (f:Film)-[:producedBy]->(s:Studio), (f)-[:filmedIn]->(c:Country) ' +
      "WHERE s.name = 'Halcyon Pictures' RETURN DISTINCT c.name",
    source: `${HERE} — category 1 (two hops through a join)`,
  },
  {
    id: 'agg-films-released-1998',
    category: 'aggregation',
    question: 'How many films were released in 1998?',
    gold: 'MATCH (f:Film) WHERE f.year = 1998 RETURN COUNT(f)',
    source: `${HERE} — category 2 (count under a filter)`,
  },
  {
    id: 'agg-ferris-budget',
    category: 'aggregation',
    question: 'What is the total budget of the films directed by Owen Ferris?',
    gold: "MATCH (d:Director)-[:directed]->(f:Film) WHERE d.fullName = 'Owen Ferris' RETURN SUM(f.budget)",
    source: `${HERE} — category 2 (sum over a join)`,
  },
  {
    id: 'agg-actors-born-portugal',
    category: 'aggregation',
    question: 'How many actors were born in Portugal?',
    gold: "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE c.name = 'Portugal' RETURN COUNT(a)",
    source: `${HERE} — category 2 (count over the multi-pair relationship type)`,
  },
  {
    id: 'agg-biggest-studio',
    category: 'aggregation',
    question: 'Which studio has the most employees, and how many employees does it have?',
    gold: 'MATCH (s:Studio) RETURN s.name, s.employees ORDER BY s.employees DESC LIMIT 1',
    source: `${HERE} — category 2 (top-1 with a grouped measure)`,
  },
  {
    id: 'bool-nell-in-salt-road',
    category: 'boolean',
    question: 'Did Nell Ardent act in Salt Road?',
    gold:
      'MATCH (a:Actor)-[:actedIn]->(f:Film) ' +
      "WHERE a.stageName = 'Nell Ardent' AND f.title = 'Salt Road' RETURN a.stageName",
    yesNo: true,
    source: `${HERE} — category 3 (answer: No)`,
  },
  {
    id: 'bool-short-film-in-chile',
    category: 'boolean',
    question: 'Is there a film that was filmed in Chile and runs for less than 90 minutes?',
    gold:
      'MATCH (f:Film)-[:filmedIn]->(c:Country) ' +
      "WHERE c.name = 'Chile' AND f.runtime < 90 RETURN f.title",
    yesNo: true,
    source: `${HERE} — category 3 (answer: Yes, Salt Road)`,
  },
  {
    id: 'bool-ferris-northlight',
    category: 'boolean',
    question: 'Has Owen Ferris ever directed a film that was produced by Northlight?',
    gold:
      'MATCH (d:Director)-[:directed]->(f:Film)-[:producedBy]->(s:Studio) ' +
      "WHERE d.fullName = 'Owen Ferris' AND s.name = 'Northlight' RETURN f.title",
    yesNo: true,
    source: `${HERE} — category 3 (answer: No; the join exists, the constant does not)`,
  },
  {
    id: 'bool-icelandic-narrator',
    category: 'boolean',
    question: 'Is there an actor who was born in Iceland and narrated a film?',
    gold:
      'MATCH (a:Actor)-[:bornIn]->(c:Country), (f:Film)-[:narratedBy]->(a) ' +
      "WHERE c.name = 'Iceland' RETURN a.stageName",
    yesNo: true,
    source: `${HERE} — category 3 (answer: Yes, Nell Ardent)`,
  },
  {
    id: 'bool-nadar-budget',
    category: 'boolean',
    question: 'Did Priya Nadar direct a film with a budget above 30?',
    gold:
      'MATCH (d:Director)-[:directed]->(f:Film) ' +
      "WHERE d.fullName = 'Priya Nadar' AND f.budget > 30 RETURN f.title",
    yesNo: true,
    source: `${HERE} — category 3 (answer: No, the budget is 18)`,
  },
  {
    id: 'hop-kestrel-iceland-actors',
    category: 'multi-hop',
    question: 'Which actors acted in a film directed by Mira Kestrel that was filmed in Iceland?',
    gold:
      'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country), (a:Actor)-[:actedIn]->(f) ' +
      "WHERE d.fullName = 'Mira Kestrel' AND c.name = 'Iceland' RETURN a.stageName",
    source: `${HERE} — category 4 (three hops, one of them shared)`,
  },
  {
    id: 'hop-biggest-studio-countries',
    category: 'multi-hop',
    question: 'For the studio with the most employees, which countries were its films filmed in?',
    gold:
      'MATCH (s:Studio) WITH s ORDER BY s.employees DESC LIMIT 1 ' +
      'MATCH (f:Film)-[:producedBy]->(s), (f)-[:filmedIn]->(c:Country) RETURN c.name',
    source: `${HERE} — category 4 (a top-1 that feeds a join)`,
  },
  {
    id: 'hop-directors-two-countries',
    category: 'multi-hop',
    question: 'Which directors made films that were filmed in more than one country?',
    gold:
      'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country) ' +
      'WITH d, COUNT(DISTINCT c) AS countries WHERE countries > 1 RETURN d.fullName',
    source: `${HERE} — category 4 (group by an entity rather than a property)`,
  },
  {
    id: 'agg-average-runtime-new-studios',
    category: 'aggregation',
    question: 'What is the average runtime of the films produced by the studios founded after 1990?',
    gold:
      'MATCH (f:Film)-[:producedBy]->(s:Studio) ' +
      'WHERE s.founded > 1990 RETURN AVG(f.runtime)',
    source: `${HERE} — category 2 (an average reached through two hops)`,
  },
  {
    id: 'hop-castmates-of-okada',
    category: 'multi-hop',
    // "other" was missing, and the gold has always excluded her. Without it the question asked
    // "which actors" and the answer includes Hana — she acted in a film she acted in, which is true
    // and vacuous. The gold's `<>` is the interesting half of the question; a question that does
    // not say "other" cannot be read as needing it, so the question was the thing that was wrong.
    // Fixed here rather than in the scorer: the scorer's rule is "same question, same answer", and
    // loosening it to accept the subject of a co-occurrence would make every one of these questions
    // pass by returning the person it names.
    question: 'Which other actors acted in the same film as Hana Okada?',
    gold:
      'MATCH (a:Actor)-[:actedIn]->(f:Film)<-[:actedIn]-(b:Actor) ' +
      "WHERE a.stageName = 'Hana Okada' AND b.stageName <> 'Hana Okada' RETURN DISTINCT b.stageName",
    source: `${HERE} — category 4 (a co-occurrence, which needs the reversed pattern)`,
  },
  {
    id: 'hop-kestrel-birthplace-films',
    category: 'multi-hop',
    question: 'Which films were filmed in the country where Mira Kestrel was born?',
    gold:
      'MATCH (d:Director)-[:bornIn]->(c:Country), (f:Film)-[:filmedIn]->(c) ' +
      "WHERE d.fullName = 'Mira Kestrel' RETURN f.title",
    source: `${HERE} — category 4 (two patterns sharing a node of the multi-pair type)`,
  },
];

/** The fixture this corpus is asked against, re-exported so a runner imports one module. */
export const CINEMA_BENCH_FIXTURE: CypherEngineOptions = CINEMA_FIXTURE;
