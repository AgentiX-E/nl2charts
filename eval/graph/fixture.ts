/**
 * The graph the LDBC-shaped corpus is read against.
 *
 * The corpus in `corpus.ts` is written against the LDBC social-network schema, whose published
 * questions name concrete people, tags, places and post ids. Those questions are only executable
 * against a graph that contains their constants, and the SF1 dataset that does is tens of gigabytes
 * — more than a CI job can carry, and far more than the pipeline needs to be measured.
 *
 * So the fixture is the *smallest graph the corpus can be asked against*: every constant a question
 * names, and nothing else. The consequence is stated rather than hidden: the counts in this file
 * are not LDBC's counts, so an answer of "3" does not mean LDBC's "3229". What is measured is
 * whether a generated query means the same thing as the human query — both run on this graph, and
 * their results are compared to each other. That is the only comparison that survives a change of
 * fixture, and it is the one `run.ts` makes.
 *
 * Two rules keep the fixture honest. Every entity appears once under one label: the adapter builds
 * one relationship table per (type, from-label, to-label), so a node with two labels would be
 * addressable as two tables and as an edge endpoint only once. And every gold query in the corpus
 * must be *decidable* here: one that returns rows, or a yes/no question whose answer is genuinely
 * "No". An empty row-shaped gold would make a wrong query and a right one indistinguishable, which
 * is the failure mode a benchmark exists to avoid; an empty yes/no gold is the opposite — the
 * answer is a truth, and a query that returns rows is caught as a "Yes". The corpus test asserts
 * the weaker of the two per case rather than one rule for both shapes.
 */
import type { CypherEngineOptions } from '@agentix-e/nl2charts-node/graph';

type Node = CypherEngineOptions['nodes'][number];
type Edge = CypherEngineOptions['edges'][number];

/** A node with one label and the properties the corpus reads. */
function node(id: string, label: string, props: Record<string, string | number | boolean>): Node {
  return { id, labels: [label], props };
}

const places: Node[] = [
  node('glasgow', 'Place', { pid: 1, name: 'Glasgow', type: 'city' }),
  node('berlin', 'Place', { pid: 2, name: 'Berlin', type: 'city' }),
  node('mumbai', 'Place', { pid: 3, name: 'Mumbai', type: 'city' }),
  node('paris', 'Place', { pid: 4, name: 'Paris', type: 'city' }),
  node('manila', 'Place', { pid: 5, name: 'Manila', type: 'city' }),
  node('toronto', 'Place', { pid: 6, name: 'Toronto', type: 'city' }),
  node('tallinn', 'Place', { pid: 7, name: 'Tallinn', type: 'city' }),
  node('india', 'Place', { pid: 8, name: 'India', type: 'country' }),
  node('brazil', 'Place', { pid: 9, name: 'Brazil', type: 'country' }),
  node('mexico', 'Place', { pid: 10, name: 'Mexico', type: 'country' }),
  node('kenya', 'Place', { pid: 11, name: 'Kenya', type: 'country' }),
  node('belaru', 'Place', { pid: 12, name: 'Belaru', type: 'country' }),
];

const tags: Node[] = [
  node('napoleon', 'Tag', { pid: 101, name: 'Napoleon' }),
  node('zulu', 'Tag', { pid: 102, name: 'Zulu' }),
  node('jamaica', 'Tag', { pid: 103, name: 'Jamaica' }),
  node('cate', 'Tag', { pid: 104, name: 'Cate_Blanchett' }),
  node('norah', 'Tag', { pid: 105, name: 'Norah_Jones' }),
  node('shakespeare', 'Tag', { pid: 106, name: 'William_Shakespeare' }),
  node('copernicus', 'Tag', { pid: 107, name: 'Copernicus' }),
  node('churchill', 'Tag', { pid: 108, name: 'Winston_Churchill' }),
  node('franklin', 'Tag', { pid: 109, name: 'Benjamin_Franklin' }),
];

const tagclasses: Node[] = [
  node('athlete', 'Tagclass', { pid: 201, name: 'Athlete' }),
  node('britishroyalty', 'Tagclass', { pid: 202, name: 'BritishRoyalty' }),
];

const organisations: Node[] = [
  node('nova_air', 'Organisation', { pid: 301, name: 'Nova_Air', type: 'company' }),
  node('air_tanzania', 'Organisation', { pid: 302, name: 'Air_Tanzania', type: 'company' }),
  node('mdlr', 'Organisation', { pid: 303, name: 'MDLR_Airlines', type: 'company' }),
  node('linxair', 'Organisation', { pid: 304, name: 'Linxair', type: 'company' }),
  node('iisc', 'Organisation', { pid: 305, name: 'Indian_Institute_of_Science', type: 'university' }),
  node('oxford', 'Organisation', { pid: 306, name: 'The_Oxford_Educational_Institutions', type: 'university' }),
  node('mit', 'Organisation', { pid: 307, name: 'MIT_School_of_Engineering', type: 'university' }),
  node('norwegian', 'Organisation', { pid: 308, name: 'Norwegian_School_of_Sport_Sciences', type: 'university' }),
];

const persons: Node[] = [
  node('thomas_brown', 'Person', { pid: 401, firstName: 'Thomas', lastName: 'Brown', browserUsed: 'Firefox' }),
  node('lei_zhang', 'Person', { pid: 402, firstName: 'Lei', lastName: 'Zhang', browserUsed: 'Chrome' }),
  node('alfredo_gomez', 'Person', { pid: 403, firstName: 'Alfredo', lastName: 'Gomez', browserUsed: 'Chrome' }),
  node('akihiko_choi', 'Person', { pid: 404, firstName: 'Akihiko', lastName: 'Choi', browserUsed: 'Safari' }),
  node('hans_johansson', 'Person', { pid: 405, firstName: 'Hans', lastName: 'Johansson', browserUsed: 'Firefox' }),
  node('rafael_alonso', 'Person', { pid: 406, firstName: 'Rafael', lastName: 'Alonso', browserUsed: 'Chrome' }),
  node('bill_moore', 'Person', { pid: 407, firstName: 'Bill', lastName: 'Moore', browserUsed: 'Safari' }),
  node('amit_singh', 'Person', { pid: 408, firstName: 'Amit', lastName: 'Singh', browserUsed: 'Chrome' }),
  node('justine_fenter', 'Person', { pid: 409, firstName: 'Justine', lastName: 'Fenter', browserUsed: 'Safari' }),
  node('emilio_fernandez', 'Person', { pid: 410, firstName: 'Emilio', lastName: 'Fernandez', browserUsed: 'Firefox' }),
  node('bravo_one', 'Person', { pid: 411, firstName: 'Ana', lastName: 'Bravo', browserUsed: 'Chrome' }),
  node('bravo_two', 'Person', { pid: 412, firstName: 'Luis', lastName: 'Bravo', browserUsed: 'Safari' }),
  node('gurung', 'Person', { pid: 10995116287854, firstName: 'Maya', lastName: 'Gurung', browserUsed: 'Firefox' }),
  node('taro_yamada', 'Person', { pid: 414, firstName: 'Taro', lastName: 'Yamada', browserUsed: 'Chrome' }),
  node('mads_haugland', 'Person', { pid: 415, firstName: 'Mads', lastName: 'Haugland', browserUsed: 'Firefox' }),
];

const posts: Node[] = [
  node('post_zulu', 'Post', {
    pid: 962077547172,
    content: 'Zulu warriors and the history of the kingdom',
    length: 44,
    browserUsed: 'Chrome',
    language: 'en',
  }),
  node('post_safari', 'Post', {
    pid: 1649268446863,
    content: 'Safari in Kenya, a field note',
    length: 27,
    browserUsed: 'Safari',
    language: 'en',
  }),
  node('post_copernicus', 'Post', {
    pid: 1649268446864,
    content: 'Copernicus and the heliocentric model',
    length: 36,
    browserUsed: 'Chrome',
    language: 'en',
  }),
  node('post_jamaica', 'Post', {
    pid: 1649268446865,
    content: 'Jamaica, a travelogue',
    length: 22,
    browserUsed: 'Firefox',
    language: 'en',
  }),
  node('post_cate', 'Post', {
    pid: 1649268446866,
    content: 'Cate Blanchett on stage',
    length: 24,
    browserUsed: 'Chrome',
    language: 'en',
  }),
];

const comments: Node[] = [
  node('comment_long', 'Comment', {
    pid: 1924145496676,
    content:
      'A long comment about Zulu history that runs well past one hundred characters, because the corpus asks for comments of size greater than one hundred and an empty answer would make a wrong query look right.',
    length: 172,
    browserUsed: 'Chrome',
  }),
  node('comment_short', 'Comment', {
    pid: 1924145496677,
    content: 'short',
    length: 5,
    browserUsed: 'Firefox',
  }),
  node('comment_churchill', 'Comment', {
    pid: 1924145496678,
    content: 'Winston Churchill and the war years',
    length: 34,
    browserUsed: 'Safari',
  }),
  node('comment_jamaica', 'Comment', {
    pid: 1924145496679,
    content: 'A reply about Jamaica',
    length: 20,
    browserUsed: 'Chrome',
  }),
];

const forums: Node[] = [
  node('forum_johnbrown', 'Forum', { pid: 501, title: 'The John Brown reading circle' }),
  node('forum_norah', 'Forum', { pid: 502, title: 'Norah Jones listeners' }),
];

/** An edge: the adapter names its endpoints by the nodes' single label. */
function edge(from: string, type: string, to: string, props: Record<string, string | number> = {}): Edge {
  return { from, to, type, props };
}

const edges: Edge[] = [
  // Where people live and what they care about.
  edge('thomas_brown', 'personIsLocatedIn', 'glasgow'),
  edge('thomas_brown', 'hasInterest', 'napoleon'),
  edge('akihiko_choi', 'personIsLocatedIn', 'glasgow'),
  edge('akihiko_choi', 'hasInterest', 'norah'),
  edge('hans_johansson', 'personIsLocatedIn', 'tallinn'),
  edge('bill_moore', 'personIsLocatedIn', 'paris'),
  edge('amit_singh', 'personIsLocatedIn', 'mumbai'),
  edge('justine_fenter', 'personIsLocatedIn', 'toronto'),
  edge('taro_yamada', 'personIsLocatedIn', 'manila'),
  edge('taro_yamada', 'hasInterest', 'cate'),
  edge('mads_haugland', 'personIsLocatedIn', 'berlin'),
  edge('rafael_alonso', 'personIsLocatedIn', 'berlin'),

  // Interests that make a question about a tag answerable.
  edge('hans_johansson', 'hasInterest', 'shakespeare'),
  edge('amit_singh', 'hasInterest', 'shakespeare'),
  edge('justine_fenter', 'hasInterest', 'churchill'),
  edge('mads_haugland', 'hasInterest', 'copernicus'),

  // Study and work.
  edge('hans_johansson', 'studyAt', 'oxford'),
  edge('amit_singh', 'studyAt', 'mit'),
  edge('taro_yamada', 'studyAt', 'iisc'),
  edge('mads_haugland', 'studyAt', 'norwegian'),
  edge('bravo_one', 'workAt', 'nova_air'),
  edge('bravo_two', 'workAt', 'nova_air'),
  edge('akihiko_choi', 'workAt', 'mdlr'),
  edge('lei_zhang', 'workAt', 'mdlr'),
  edge('thomas_brown', 'workAt', 'mdlr'),
  edge('gurung', 'workAt', 'air_tanzania'),
  edge('emilio_fernandez', 'workAt', 'linxair'),

  // Known-to edges for the two-hop questions.
  edge('hans_johansson', 'knows', 'mads_haugland'),
  edge('amit_singh', 'knows', 'thomas_brown'),

  // Authorship.
  edge('post_zulu', 'postHasCreator', 'lei_zhang'),
  edge('post_safari', 'postHasCreator', 'justine_fenter'),
  edge('post_copernicus', 'postHasCreator', 'amit_singh'),
  edge('post_jamaica', 'postHasCreator', 'mads_haugland'),
  edge('post_cate', 'postHasCreator', 'taro_yamada'),
  edge('comment_long', 'commentHasCreator', 'alfredo_gomez'),
  edge('comment_short', 'commentHasCreator', 'alfredo_gomez'),
  edge('comment_churchill', 'commentHasCreator', 'justine_fenter'),
  edge('comment_jamaica', 'commentHasCreator', 'hans_johansson'),

  // Tagging.
  edge('post_zulu', 'postHasTag', 'zulu'),
  edge('post_jamaica', 'postHasTag', 'jamaica'),
  edge('post_cate', 'postHasTag', 'cate'),
  edge('post_copernicus', 'postHasTag', 'copernicus'),
  edge('comment_churchill', 'commentHasTag', 'churchill'),
  edge('comment_jamaica', 'commentHasTag', 'jamaica'),
  edge('comment_long', 'commentHasTag', 'copernicus'),
  edge('forum_johnbrown', 'forumHasTag', 'franklin'),
  edge('forum_johnbrown', 'forumHasTag', 'napoleon'),
  edge('forum_norah', 'forumHasTag', 'norah'),
  edge('forum_norah', 'forumHasTag', 'shakespeare'),

  // Tag taxonomy.
  edge('franklin', 'hasType', 'athlete'),
  edge('napoleon', 'hasType', 'athlete'),
  edge('shakespeare', 'hasType', 'athlete'),
  edge('norah', 'hasType', 'britishroyalty'),
  edge('cate', 'hasType', 'britishroyalty'),

  // Where posts and comments were made.
  edge('post_copernicus', 'postIsLocatedIn', 'mumbai'),
  edge('post_jamaica', 'postIsLocatedIn', 'brazil'),
  edge('post_cate', 'postIsLocatedIn', 'mexico'),
  edge('comment_jamaica', 'commentIsLocatedIn', 'kenya'),
  edge('comment_churchill', 'commentIsLocatedIn', 'india'),
  edge('comment_long', 'commentIsLocatedIn', 'belaru'),

  // Replies, so a reply-shaped question has a path.
  edge('comment_jamaica', 'replyOfPost', 'post_jamaica'),
  edge('comment_churchill', 'replyOfPost', 'post_cate'),

  // Likes.
  edge('bill_moore', 'likePost', 'post_safari'),
  edge('thomas_brown', 'likePost', 'post_zulu'),
  edge('akihiko_choi', 'likePost', 'post_zulu'),
  edge('gurung', 'likeComment', 'comment_long'),
  edge('taro_yamada', 'likeComment', 'comment_short'),

  // Membership and moderation.
  edge('forum_johnbrown', 'hasModerator', 'emilio_fernandez'),
  edge('forum_norah', 'hasModerator', 'gurung'),
  edge('forum_johnbrown', 'hasMember', 'akihiko_choi'),
  edge('forum_norah', 'hasMember', 'gurung'),
  edge('forum_norah', 'hasMember', 'taro_yamada'),

  // Where organisations sit.
  edge('iisc', 'organisationIsLocatedIn', 'india'),
  edge('oxford', 'organisationIsLocatedIn', 'glasgow'),
  edge('mit', 'organisationIsLocatedIn', 'berlin'),
  edge('norwegian', 'organisationIsLocatedIn', 'tallinn'),
];

export const LDBC_FIXTURE: CypherEngineOptions = {
  nodes: [...places, ...tags, ...tagclasses, ...organisations, ...persons, ...posts, ...comments, ...forums],
  edges,
  // The business identifier LDBC's questions name when they say "the post with ID …". It is the
  // only column in this fixture that addresses a row rather than describing it, and saying so is
  // what lets a plan tell an addressed column from an answered one.
  identifierProperty: 'pid',
};
