/**
 * The Text2Cypher corpus: twenty questions a human wrote for the LDBC social-network schema.
 *
 * The questions and their shapes are the ones in the Kuzu Text2Cypher study's human-annotated
 * evaluation set (`eval_data/questions_and_cypher.txt`, LDBC-SNB): exact matching, counting and
 * aggregation, yes/no questions, and multi-hop paths. Three adaptations were necessary to make a
 * published question run against a fixture this repository can carry, and each is a change of
 * spelling rather than of meaning:
 *
 * 1. Double-quoted string values became single-quoted — Kuzu reads `"x"` as an identifier.
 * 2. `TagClass` became `Tagclass`, which is the table the schema creates.
 * 3. The business `ID` column is spelled `pid`, because Kuzu compares column names without case
 *    and the adapter's node key is `id`; a schema that spells its identifier `ID` cannot also hold
 *    the fixture's key. The spelling is the only thing that changed — the numbers are LDBC's.
 *
 * `size(c.content)` runs unchanged: Kuzu's string length is `size`, not `length` (which is the
 * recursive-relationship function), and the published annotation was written for it.
 *
 * Two published questions were left out rather than adapted: their annotation carries no query, so
 * there is nothing to compare a generated one against. A corpus that scored a question with no gold
 * would be scoring the scorer.
 *
 * `yesNo` marks the questions whose answer is a yes or a no. The published annotations answer those
 * with a list of rows and a human word ("Yes", "No"), so an equality over result sets would call a
 * correct `count(x) > 0 AS present` wrong. For those cases the comparison is whether the result is
 * non-empty, which is the same question the human answered.
 */
import type { CypherEngineOptions } from '@agentix-e/nl2charts-node/graph';
import { LDBC_FIXTURE } from './fixture.js';

export type GraphBenchCategory = 'exact' | 'aggregation' | 'boolean' | 'multi-hop';

export interface GraphBenchCase {
  readonly id: string;
  readonly category: GraphBenchCategory;
  readonly question: string;
  /** The human query, adapted only in the three spellings named above. */
  readonly gold: string;
  /** True when a yes/no question is annotated with the rows that make it yes. */
  readonly yesNo?: boolean;
  /** Where the question came from, so a reading can be traced without this file. */
  readonly source: string;
}

const LDBC = 'kuzudb/text2cypher eval_data (LDBC-SNB human-annotated)';

export const GRAPH_BENCH_CASES: readonly GraphBenchCase[] = [
  {
    id: 'exact-names-glasgow-napoleon',
    category: 'exact',
    question: 'What are the names of people who live in Glasgow, and are interested in the tag Napoleon?',
    gold:
      "MATCH (p:Person)-[:personIsLocatedIn]->(pl:Place), (p)-[:hasInterest]->(t:Tag) " +
      "WHERE pl.name = 'Glasgow' AND t.name = 'Napoleon' RETURN p.firstName, p.lastName",
    source: `${LDBC} — category 1, Q1`,
  },
  {
    id: 'exact-post-ids-lei-zhang-zulu',
    category: 'exact',
    question: 'Show me the IDs of all posts by Lei Zhang whose content has the term Zulu.',
    gold:
      "MATCH (p:Person)<-[:postHasCreator]-(post:Post) " +
      "WHERE p.firstName = 'Lei' AND p.lastName = 'Zhang' AND post.content CONTAINS 'Zulu' RETURN post.pid",
    source: `${LDBC} — category 1, Q2`,
  },
  {
    id: 'exact-long-comments-alfredo',
    category: 'exact',
    question: 'Give me the comment IDs of Alfredo Gomez of size greater than 100',
    gold:
      "MATCH (p:Person)<-[:commentHasCreator]-(c:Comment) " +
      "WHERE p.firstName = 'Alfredo' AND p.lastName = 'Gomez' AND size(c.content) > 100 RETURN c.pid",
    source: `${LDBC} — category 1, Q4`,
  },
  {
    id: 'exact-employees-nova-air-bravo',
    category: 'exact',
    question: 'List the IDs of employees who work at Nova_Air and whose last name is Bravo.',
    gold:
      "MATCH (p:Person)-[:workAt]->(o:Organisation) " +
      "WHERE o.name = 'Nova_Air' AND p.lastName CONTAINS 'Bravo' RETURN p.pid",
    source: `${LDBC} — category 1, Q6`,
  },
  {
    id: 'exact-commenters-on-cate-posts',
    category: 'exact',
    question: 'What are the unique IDs of persons who commented on posts that have the tag Cate_Blanchett?',
    gold:
      'MATCH (p:Person)<-[:commentHasCreator]-(c:Comment)-[:replyOfPost]->(post:Post)-[:postHasTag]->(t:Tag) ' +
      "WHERE t.name = 'Cate_Blanchett' RETURN DISTINCT p.pid",
    // The published annotation omits the edge between a comment and the post it replies to, so its
    // query cannot be run. The question's wording is what the gold follows.
    source: `${LDBC} — category 1, Q10 (query completed from the question)`,
  },
  {
    id: 'agg-top-employer-not-university',
    category: 'aggregation',
    question:
      "Which organization that's not of the type university has the most persons working in them, and how many employees do they have?",
    gold:
      "MATCH (p:Person)-[:workAt]->(o:Organisation) WHERE o.type <> 'university' " +
      'RETURN o.name, COUNT(DISTINCT p.pid) AS num_e ORDER BY num_e DESC LIMIT 1',
    source: `${LDBC} — category 2, Q1`,
  },
  {
    id: 'agg-athlete-tagclass-forums',
    category: 'aggregation',
    question: 'How many forums are there with tags belonging to the Athlete tagclass?',
    gold:
      'MATCH (f:Forum)-[:forumHasTag]->(:Tag)-[:hasType]->(tc:Tagclass) ' +
      "WHERE tc.name = 'Athlete' RETURN COUNT(DISTINCT f.pid)",
    source: `${LDBC} — category 2, Q4`,
  },
  {
    id: 'agg-oxford-shakespeare-interest',
    category: 'aggregation',
    question: 'How many people studying at The_Oxford_Educational_Institutions have an interest in the tag William_Shakespeare?',
    gold:
      'MATCH (p:Person)-[:studyAt]->(o:Organisation), (p)-[:hasInterest]->(t:Tag) ' +
      "WHERE o.name = 'The_Oxford_Educational_Institutions' AND t.name = 'William_Shakespeare' RETURN COUNT(p) AS num_p",
    source: `${LDBC} — category 2, Q8`,
  },
  {
    id: 'agg-mumbai-copernicus-posts',
    category: 'aggregation',
    question: 'How many posts with content containing the term Copernicus were created by persons located in Mumbai?',
    gold:
      'MATCH (p:Person)-[:personIsLocatedIn]->(l:Place)<-[:postIsLocatedIn]-(p2:Post) ' +
      "WHERE l.name = 'Mumbai' AND p2.content CONTAINS 'Copernicus' RETURN COUNT(p2)",
    source: `${LDBC} — category 2, Q6`,
  },
  {
    id: 'agg-likes-on-rafael-comments',
    category: 'aggregation',
    question: 'What is the total number of persons who liked comments created by Rafael Alonso?',
    gold:
      'MATCH (p:Person)<-[:commentHasCreator]-(c:Comment)<-[:likeComment]-(p2:Person) ' +
      "WHERE p.firstName = 'Rafael' AND p.lastName = 'Alonso' RETURN COUNT(DISTINCT p2) AS num_persons",
    source: `${LDBC} — category 2, Q3`,
  },
  {
    id: 'bool-bill-moore-liked-post',
    category: 'boolean',
    question: 'Has the person named Bill Moore liked the post with ID 1649268446863?',
    gold:
      'MATCH (p:Post)<-[:likePost]-(p2:Person) ' +
      "WHERE p2.firstName = 'Bill' AND p2.lastName = 'Moore' AND p.pid = 1649268446863 RETURN p.pid",
    yesNo: true,
    source: `${LDBC} — category 3, Q1`,
  },
  {
    id: 'bool-paris-cate-interest',
    category: 'boolean',
    question: 'Is there a person who lives in Paris and has an interest in the Cate_Blanchett?',
    gold:
      'MATCH (p:Person)-[:personIsLocatedIn]->(l:Place), (p)-[:hasInterest]->(t:Tag) ' +
      "WHERE l.name = 'Paris' AND t.name = 'Cate_Blanchett' RETURN p.pid, t.name",
    yesNo: true,
    source: `${LDBC} — category 3, Q4 (answer: No)`,
  },
  {
    id: 'bool-amit-knows-mit-student',
    category: 'boolean',
    // The published annotation's query — `(p)-[:studyAt]->(o), (p)-[:knows]->(p2)` — asks whether a
    // person who studies at MIT knows anybody, which is not the question. On the SF1 graph the
    // answer coincides with "No" because Amit Singh does not study at MIT there; in this fixture he
    // does (the edge exists to make `studyAt` answerable), so the published query returns Thomas
    // Brown and the case said "Yes" while its own annotation said "No". The question's wording is
    // what the gold follows, as it is for `exact-commenters-on-cate-posts`: the query was rewritten
    // in round 293 and the answer is now the annotated "No" — a genuine negative, where a
    // generator that answers "does Amit know anyone at all" gets "Yes" and is caught.
    question: 'Does Amit Singh know anyone who has studied at MIT_School_of_Engineering?',
    gold:
      'MATCH (p:Person)-[:knows]->(p2:Person)-[:studyAt]->(o:Organisation) ' +
      "WHERE o.name = 'MIT_School_of_Engineering' AND p.firstName = 'Amit' AND p.lastName = 'Singh' RETURN p2.pid",
    yesNo: true,
    source: `${LDBC} — category 3, Q6 (answer: No; query written from the question)`,
  },
  {
    id: 'bool-gurung-moderates-norah-forum',
    category: 'boolean',
    question: "Is there a person with the last name Gurung who's a moderator of a forum with the tag Norah_Jones?",
    gold:
      'MATCH (p:Person)<-[:hasModerator]-(f:Forum)-[:forumHasTag]->(t:Tag) ' +
      "WHERE t.name = 'Norah_Jones' AND p.lastName = 'Gurung' RETURN p.lastName",
    yesNo: true,
    source: `${LDBC} — category 3, Q3`,
  },
  {
    id: 'bool-justine-safari-post',
    category: 'boolean',
    question: 'Has the person Justine Fenter written a post using the Safari browser?',
    gold:
      'MATCH (p:Person)<-[:postHasCreator]-(post:Post) ' +
      "WHERE p.firstName = 'Justine' AND p.lastName = 'Fenter' AND post.browserUsed CONTAINS 'Safari' " +
      'RETURN COUNT(post) > 0 AS hasWrittenPostWithSafari',
    yesNo: true,
    source: `${LDBC} — category 3, Q10`,
  },
  {
    id: 'hop-johansson-knows-tallinn-graduate',
    category: 'multi-hop',
    question: 'Which persons with the last name Johansson know a person who studied at a university located in Tallinn?',
    gold:
      'MATCH (p:Person)-[:knows]->(p2:Person)-[:studyAt]->(o:Organisation)-[:organisationIsLocatedIn]->(l:Place) ' +
      "WHERE l.name = 'Tallinn' AND p.lastName = 'Johansson' RETURN p.firstName, p.lastName",
    source: `${LDBC} — category 1, Q9`,
  },
  {
    id: 'hop-most-comments-by-place',
    category: 'multi-hop',
    question: 'In which place are there the most comments whose tag contains the term Copernicus, and how many comments are there?',
    gold:
      'MATCH (c:Comment)-[:commentHasTag]->(t:Tag), (c)-[:commentIsLocatedIn]->(l:Place) ' +
      "WHERE t.name CONTAINS 'Copernicus' RETURN l.name, COUNT(c) AS comment_count ORDER BY comment_count DESC LIMIT 1",
    source: `${LDBC} — category 2, Q9`,
  },
  {
    id: 'hop-top-interest-at-iisc',
    category: 'multi-hop',
    question: 'For people who studied at Indian_Institute_of_Science, what tag are they most interested in?',
    gold:
      'MATCH (p:Person)-[:studyAt]->(o:Organisation), (p)-[:hasInterest]->(t:Tag) ' +
      "WHERE o.name = 'Indian_Institute_of_Science' RETURN t.name, COUNT(t) AS tag_count ORDER BY tag_count DESC LIMIT 1",
    source: `${LDBC} — category 2, Q7`,
  },
  {
    id: 'hop-member-forum-tags',
    category: 'multi-hop',
    question: 'Are there any forums with the tag that person ID 10995116287854 is a member of?',
    gold:
      'MATCH (f:Forum)-[:hasMember]->(p:Person), (f)-[:forumHasTag]->(t:Tag) ' +
      'WHERE p.pid = 10995116287854 RETURN f.pid, t.name',
    yesNo: true,
    source: `${LDBC} — category 3, Q7`,
  },
  {
    id: 'hop-toronto-churchill-comment',
    category: 'multi-hop',
    question: 'Did any person from Toronto create a comment with the tag Winston_Churchill?',
    gold:
      'MATCH (c:Comment)-[:commentHasCreator]->(p2:Person), (p2)-[:personIsLocatedIn]->(l:Place), ' +
      '(c)-[:commentHasTag]->(t:Tag) ' +
      "WHERE l.name = 'Toronto' AND t.name = 'Winston_Churchill' RETURN p2.pid",
    yesNo: true,
    source: `${LDBC} — category 3, Q8`,
  },
];

/** The fixture the corpus is asked against, re-exported so a runner imports one module. */
export const GRAPH_BENCH_FIXTURE: CypherEngineOptions = LDBC_FIXTURE;
