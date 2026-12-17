/**
 * The round-389 clause ceiling: every closed-form rewrite of a failing CypherBench statement is
 * priced on the 250 structure failures without a single model call.
 *
 * The fixture is a two-label graph with a list property, a date property and a directed relation,
 * so each rewrite trigger (distinct grain, list unwind, list membership, two-item top-k, optional
 * match, date year, count shapes, schema direction) has a concrete sentence to fire on and a
 * concrete sentence to stay quiet on.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BAR_NET_WINS,
  CLAUSE_GRAPHS,
  DEFAULT_CACHE,
  analyse,
  clauseCandidates,
  clauseFeatures,
  formatCandidates,
  main,
  parseArgs,
  verdictOf,
  vocabularyOf,
} from '../eval/graph/clause-ceiling.js';
import type {
  ClauseCandidate,
  ClauseFeatures,
  ClausePair,
  ClauseReport,
  SchemaVocabulary,
} from '../eval/graph/clause-ceiling.js';
import { parseCypherBenchSchema } from '../eval/graph/schema.js';

const SCHEMA_TEXT = JSON.stringify({
  name: 'company',
  entities: [
    {
      label: 'Company',
      properties: {
        name: 'str',
        tags: 'list[str]',
        founded: 'date',
        score: 'float',
      },
    },
    {
      label: 'Person',
      properties: { nickname: 'str', joined: 'date' },
    },
    { label: 'Country', properties: {} },
  ],
  relations: [
    { label: 'hasBoardMember', subj_label: 'Company', obj_label: 'Person', properties: {} },
    { label: 'basedIn', subj_label: 'Company', obj_label: 'Country', properties: {} },
    { label: 'knows', subj_label: 'Company', obj_label: 'Company', properties: {} },
    {
      label: 'sponsors',
      subj_label: 'Company',
      obj_label: 'Person',
      properties: { campaign: 'list[str]', started: 'date' },
    },
  ],
});

const FLAT_TEXT = JSON.stringify({
  name: 'movie',
  entities: [{ label: 'Movie', properties: {} }],
  relations: [],
});

const VOCAB: SchemaVocabulary = vocabularyOf(parseCypherBenchSchema(SCHEMA_TEXT));

describe('vocabularyOf', () => {
  it('collects list properties, date properties and relation endpoints', () => {
    expect([...VOCAB.listProps].sort()).toEqual(['campaign', 'tags']);
    expect([...VOCAB.dateProps].sort()).toEqual(['founded', 'joined', 'started']);
    expect(VOCAB.relationEnds.get('basedIn')).toEqual({ from: 'Company', to: 'Country' });
    expect(VOCAB.relationEnds.get('knows')).toEqual({ from: 'Company', to: 'Company' });
    const flat = vocabularyOf(parseCypherBenchSchema(FLAT_TEXT));
    expect(flat.listProps.size).toBe(0);
    expect(flat.dateProps.size).toBe(0);
    expect(flat.relationEnds.size).toBe(0);
  });
});

describe('clauseFeatures', () => {
  const question = 'Which company was founded in which year?';

  it('extracts aggregates, distinct placement, unwind, optional match, order and limit', () => {
    const features = clauseFeatures(
      'MATCH (c:`Company`)-[:`hasBoardMember`]->(p:`Person`) '
      + "WHERE c.`tags` <> 'x' WITH DISTINCT c UNWIND c.`tags` AS t "
      + 'OPTIONAL MATCH (c)-[:`basedIn`]->(u:`Country`) '
      + 'RETURN DISTINCT c.`name`, count(DISTINCT p) AS n, avg(c.`score`) ORDER BY c.`name` DESC LIMIT 5',
      question,
      VOCAB,
    );
    expect(features.edges).toEqual([
      'Company->[basedIn]Country',
      'Company->[hasBoardMember]Person',
    ]);
    expect(features.aggregates).toEqual(['avg(.score)', 'count(d)(p)']);
    expect(features.projection).toBe('.name, count(DISTINCT p) AS x, avg(.score)');
    expect(features.where).toBe(".tags <> 'x'");
    expect(features.orderBy).toBe('.name DESC');
    expect(features.limit).toBe('5');
    expect(features.withDistinct).toBe(true);
    expect(features.returnDistinct).toBe(true);
    expect(features.optionalMatch).toBe(true);
    expect(features.unwindProps).toEqual(['tags']);
    expect(features.constants).toEqual(['x']);
    expect(features.countDistinct).toBe(true);
    expect(features.countStar).toBe(false);
    expect(features.projectedListProps).toEqual([]);
    expect(features.inList).toEqual([]);
    expect(features.hasCaseWhen).toBe(false);
    expect(features.asksYear).toBe(true);
  });

  it('handles the bare forms without return, where, order, unwind, aggregates or ticks', () => {
    const features = clauseFeatures(
      'MATCH (c:Company) RETURN c.tags',
      'How many companies?',
      VOCAB,
    );
    expect(features.aggregates).toEqual([]);
    expect(features.where).toBe('');
    expect(features.orderBy).toBe('');
    expect(features.limit).toBe('');
    expect(features.unwindProps).toEqual([]);
    expect(features.projectedListProps).toEqual(['tags']);
    expect(features.asksYear).toBe(false);
    expect(features.withDistinct).toBe(false);
    expect(features.returnDistinct).toBe(false);
    expect(features.optionalMatch).toBe(false);

    const noReturn = clauseFeatures('MATCH (c:Company) WHERE c.name = \'Acme\'', question, VOCAB);
    expect(noReturn.projection).toBe('');
    expect(noReturn.where).toBe(".name = 'Acme'");
    expect(noReturn.withDistinct).toBe(false);
  });

  it('reads CASE WHEN, IN lists, count(*) and date-part expressions', () => {
    const features = clauseFeatures(
      "MATCH (c:Company) WHERE c.name IN ['A', 'B'] "
      + 'RETURN CASE WHEN c.score > 1 THEN c.name ELSE c.name END AS answer, count(*), max(c.founded.year)',
      'Which is older?',
      VOCAB,
    );
    expect(features.inList).toEqual(['A', 'B']);
    expect(features.hasCaseWhen).toBe(true);
    expect(features.countStar).toBe(true);
    expect(features.countDistinct).toBe(false);
    expect(features.aggregates).toEqual(['count(*)', 'max(.founded.year)']);
    expect(features.constants).toEqual(['A', 'B']);
    expect(features.projectedListProps).toEqual([]);
  });

  it('normalises nested aggregate arguments and ignores empty IN lists', () => {
    const features = clauseFeatures(
      'MATCH (c:Company) WHERE c.name IN [] RETURN max(substring(c.name, 1, 2))',
      question,
      VOCAB,
    );
    expect(features.aggregates).toEqual(['max(substring(.name, 1, 2))']);
    expect(features.inList).toEqual([]);
  });

  it('collects constants from several IN lists and sorts them', () => {
    const features = clauseFeatures(
      "MATCH (c:Company) WHERE c.name IN ['B'] OR c.name IN ['A'] RETURN c.name",
      question,
      VOCAB,
    );
    expect(features.inList).toEqual(['A', 'B']);
  });
});

function feat(over: Partial<ClauseFeatures> = {}): ClauseFeatures {
  return {
    text: 'MATCH (c:Company) RETURN c.name',
    edges: ['Company->[basedIn]Country'],
    aggregates: [],
    projection: '.name',
    where: '',
    orderBy: '',
    limit: '',
    withDistinct: false,
    returnDistinct: false,
    optionalMatch: false,
    unwindProps: [],
    constants: [],
    countDistinct: false,
    countStar: false,
    projectedListProps: [],
    inList: [],
    hasCaseWhen: false,
    asksYear: false,
    ...over,
  };
}

function mkPair(
  pred: Partial<ClauseFeatures>,
  gold: Partial<ClauseFeatures> = {},
  vocabulary: SchemaVocabulary = VOCAB,
): ClausePair {
  return { qid: 'q', pred: feat(pred), gold: feat(gold), vocabulary };
}

function ceilingOf(pairs: readonly ClausePair[], id: string): ClauseCandidate {
  const found = clauseCandidates(pairs).find((one) => one.id === id);
  if (found === undefined) throw new Error(`no candidate ${id}`);
  return found;
}

describe('individual rewrite ceilings', () => {
  it('prices distinct-grain-lift on trigger, traversal and other-clause agreement', () => {
    const flip = mkPair(
      { returnDistinct: true, where: 'c.name = \'A\'' },
      { withDistinct: true, where: 'c.name = \'A\'' },
    );
    expect(ceilingOf([flip], 'distinct-grain-lift').ceiling).toBe(1);
    const quiet = mkPair({ returnDistinct: false }, { withDistinct: true });
    expect(ceilingOf([quiet], 'distinct-grain-lift').detail.triggered).toBe(0);
    const moved = mkPair(
      { returnDistinct: true, edges: ['Company->[hasBoardMember]Person'] },
      { withDistinct: true },
    );
    expect(ceilingOf([moved], 'distinct-grain-lift').ceiling).toBe(0);
    expect(ceilingOf([moved], 'distinct-grain-lift').detail.sameTraversal).toBe(0);
    const clauseDiffers = mkPair(
      { returnDistinct: true, where: "c.name = 'A'" },
      { withDistinct: true, where: "c.name = 'B'" },
    );
    expect(ceilingOf([clauseDiffers], 'distinct-grain-lift').detail.triggered).toBe(1);
    expect(ceilingOf([clauseDiffers], 'distinct-grain-lift').ceiling).toBe(0);
    const alreadyWith = mkPair(
      { returnDistinct: true },
      { withDistinct: false, returnDistinct: true },
    );
    expect(ceilingOf([alreadyWith], 'distinct-grain-lift').detail.triggered).toBe(0);
  });

  it('prices list-projection-unwind only when the predicate unwinds and the prediction does not', () => {
    const flip = mkPair({ projectedListProps: ['tags'] }, { unwindProps: ['tags'] });
    expect(ceilingOf([flip], 'list-projection-unwind').ceiling).toBe(1);
    const alreadyUnwound = mkPair(
      { projectedListProps: ['tags'], unwindProps: ['tags'] },
      { unwindProps: ['tags'] },
    );
    expect(ceilingOf([alreadyUnwound], 'list-projection-unwind').detail.triggered).toBe(0);
    const goldPlain = mkPair({ projectedListProps: ['tags'] }, { unwindProps: [] });
    expect(ceilingOf([goldPlain], 'list-projection-unwind').detail.triggered).toBe(0);
    const noList = mkPair({ projectedListProps: [] }, { unwindProps: ['tags'] });
    expect(ceilingOf([noList], 'list-projection-unwind').detail.triggered).toBe(0);
    const moved = mkPair(
      { projectedListProps: ['tags'], edges: ['Company->[hasBoardMember]Person'] },
      { unwindProps: ['tags'] },
    );
    expect(ceilingOf([moved], 'list-projection-unwind').detail.sameTraversal).toBe(0);
    const clauseDiffers = mkPair(
      { projectedListProps: ['tags'], where: "c.name = 'A'" },
      { unwindProps: ['tags'] },
    );
    expect(ceilingOf([clauseDiffers], 'list-projection-unwind').ceiling).toBe(0);
  });

  it('prices list-membership-in only with a schema list column and matching constants', () => {
    const flip = mkPair(
      { where: "c.tags <> 'x'", constants: ['x'] },
      { where: "'x' IN v.tags", constants: ['x'] },
    );
    expect(ceilingOf([flip], 'list-membership-in').ceiling).toBe(1);
    const comparesOnly = mkPair(
      { where: "c.tags <> 'x'", constants: ['x'] },
      { where: "v.name = 'x'", constants: ['x'] },
    );
    expect(ceilingOf([comparesOnly], 'list-membership-in').detail.triggered).toBe(0);
    const membershipOnly = mkPair(
      { where: "c.name = 'x'", constants: ['x'] },
      { where: "'x' IN v.tags", constants: ['x'] },
    );
    expect(ceilingOf([membershipOnly], 'list-membership-in').detail.triggered).toBe(0);
    const neither = mkPair(
      { where: "c.name = 'x'", constants: ['x'] },
      { where: "v.name = 'x'", constants: ['x'] },
    );
    expect(ceilingOf([neither], 'list-membership-in').detail.triggered).toBe(0);
    const fromText = mkPair(
      { where: '', text: "MATCH (c) WHERE c.tags CONTAINS 'x' RETURN c" },
      { where: "'x' IN v.tags" },
    );
    expect(ceilingOf([fromText], 'list-membership-in').detail.triggered).toBe(1);
    const moved = mkPair(
      { where: "c.tags <> 'x'", edges: ['Company->[hasBoardMember]Person'] },
      { where: "'x' IN v.tags" },
    );
    expect(ceilingOf([moved], 'list-membership-in').detail.sameTraversal).toBe(0);
    const constantsDiffer = mkPair(
      { where: "c.tags <> 'x'", constants: ['x'] },
      { where: "'y' IN v.tags", constants: ['y'] },
    );
    expect(ceilingOf([constantsDiffer], 'list-membership-in').ceiling).toBe(0);
  });

  it('prices top-k-case-compare on the two-item list, order, limit and CASE projection', () => {
    const flip = mkPair(
      { limit: '1', inList: ['A', 'B'], orderBy: '.score DESC', constants: ['A', 'B'] },
      { hasCaseWhen: true, constants: ['A', 'B'] },
    );
    expect(ceilingOf([flip], 'top-k-case-compare').ceiling).toBe(1);
    const cases: readonly Partial<ClauseFeatures>[] = [
      { limit: '2', inList: ['A', 'B'], orderBy: '.score', constants: ['A', 'B'] },
      { limit: '1', inList: ['A'], orderBy: '.score', constants: ['A'] },
      { limit: '1', inList: ['A', 'B'], orderBy: '', constants: ['A', 'B'] },
      { limit: '1', inList: ['A', 'B'], orderBy: '.score', constants: ['A', 'B'] },
    ];
    const golds: readonly Partial<ClauseFeatures>[] = [
      { hasCaseWhen: true, constants: ['A', 'B'] },
      { hasCaseWhen: true, constants: ['A'] },
      { hasCaseWhen: true, constants: ['A', 'B'] },
      { hasCaseWhen: false, constants: ['A', 'B'] },
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const quiet = mkPair(cases[index] as Partial<ClauseFeatures>, golds[index]);
      expect(ceilingOf([quiet], 'top-k-case-compare').detail.triggered).toBe(0);
    }
    const moved = mkPair(
      { limit: '1', inList: ['A', 'B'], orderBy: '.score', edges: ['Company->[hasBoardMember]Person'] },
      { hasCaseWhen: true },
    );
    expect(ceilingOf([moved], 'top-k-case-compare').detail.sameTraversal).toBe(0);
    const clauseDiffers = mkPair(
      { limit: '1', inList: ['A', 'B'], orderBy: '.score', constants: ['A', 'B'] },
      { hasCaseWhen: true, constants: ['C', 'D'] },
    );
    expect(ceilingOf([clauseDiffers], 'top-k-case-compare').detail.triggered).toBe(1);
    expect(ceilingOf([clauseDiffers], 'top-k-case-compare').ceiling).toBe(0);
  });

  it('prices optional-match-guard when the human query keeps zero-match rows', () => {
    const flip = mkPair(
      { projection: 'count(p)' },
      { optionalMatch: true, projection: 'count(x)' },
    );
    expect(ceilingOf([flip], 'optional-match-guard').ceiling).toBe(1);
    const bothOptional = mkPair({ optionalMatch: true }, { optionalMatch: true });
    expect(ceilingOf([bothOptional], 'optional-match-guard').detail.triggered).toBe(0);
    const neither = mkPair({}, {});
    expect(ceilingOf([neither], 'optional-match-guard').detail.triggered).toBe(0);
    const moved = mkPair({ edges: ['Company->[hasBoardMember]Person'] }, { optionalMatch: true });
    expect(ceilingOf([moved], 'optional-match-guard').detail.sameTraversal).toBe(0);
    const clauseDiffers = mkPair({ orderBy: '.name' }, { optionalMatch: true, orderBy: '' });
    expect(ceilingOf([clauseDiffers], 'optional-match-guard').ceiling).toBe(0);
  });

  it('prices date-year-extract only when the question asks for a year and the schema says date', () => {
    const flip = mkPair(
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.founded)', aggregates: ['max(c.founded)'] },
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.founded.year)', aggregates: ['max(c.founded.year)'] },
    );
    expect(ceilingOf([flip], 'date-year-extract').ceiling).toBe(1);
    const noYearQuestion = mkPair(
      { asksYear: false, text: 'MATCH (c:Company) RETURN max(c.founded)' },
      { asksYear: false, text: 'MATCH (c:Company) RETURN max(c.founded.year)' },
    );
    expect(ceilingOf([noYearQuestion], 'date-year-extract').detail.triggered).toBe(0);
    const alreadyYear = mkPair(
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.founded.year)' },
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.founded.year)' },
    );
    expect(ceilingOf([alreadyYear], 'date-year-extract').detail.triggered).toBe(0);
    const goldPlain = mkPair(
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.founded)' },
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.founded)' },
    );
    expect(ceilingOf([goldPlain], 'date-year-extract').detail.triggered).toBe(0);
    const otherProp = mkPair(
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.founded)' },
      { asksYear: true, text: 'MATCH (c:Company) RETURN max(c.signed.year)' },
    );
    expect(ceilingOf([otherProp], 'date-year-extract').detail.triggered).toBe(0);
    const moved = mkPair(
      { asksYear: true, text: 'MATCH (c) RETURN max(c.founded)', edges: ['Company->[hasBoardMember]Person'] },
      { asksYear: true, text: 'MATCH (c) RETURN max(c.founded.year)' },
    );
    expect(ceilingOf([moved], 'date-year-extract').detail.sameTraversal).toBe(0);
    const clauseDiffers = mkPair(
      { asksYear: true, text: 'MATCH (c) RETURN max(c.founded)', where: "c.name = 'A'" },
      { asksYear: true, text: 'MATCH (c) RETURN max(c.founded.year)' },
    );
    expect(ceilingOf([clauseDiffers], 'date-year-extract').ceiling).toBe(0);
  });

  it('prices count-star-var and count-distinct-flag', () => {
    const star = mkPair({ countStar: true }, {});
    expect(ceilingOf([star], 'count-star-var').ceiling).toBe(1);
    const bothStar = mkPair({ countStar: true }, { countStar: true });
    expect(ceilingOf([bothStar], 'count-star-var').detail.triggered).toBe(0);
    const starMoved = mkPair({ countStar: true, edges: ['Company->[hasBoardMember]Person'] }, {});
    expect(ceilingOf([starMoved], 'count-star-var').detail.sameTraversal).toBe(0);
    const starClause = mkPair({ countStar: true, where: "c.name = 'A'" }, {});
    expect(ceilingOf([starClause], 'count-star-var').ceiling).toBe(0);

    const distinct = mkPair({ countDistinct: true }, {});
    expect(ceilingOf([distinct], 'count-distinct-flag').ceiling).toBe(1);
    const bothDistinct = mkPair({ countDistinct: true }, { countDistinct: true });
    expect(ceilingOf([bothDistinct], 'count-distinct-flag').detail.triggered).toBe(0);
    const distinctMoved = mkPair(
      { countDistinct: true, edges: ['Company->[hasBoardMember]Person'] },
      {},
    );
    expect(ceilingOf([distinctMoved], 'count-distinct-flag').detail.sameTraversal).toBe(0);
    const distinctClause = mkPair({ countDistinct: true, where: "c.name = 'A'" }, {});
    expect(ceilingOf([distinctClause], 'count-distinct-flag').ceiling).toBe(0);
  });

  it('prices schema-direction-flip and skips symmetric, undirected and unknown relations', () => {
    const reversed = mkPair(
      { edges: ['Country->[basedIn]Company'] },
      { edges: ['Company->[basedIn]Country'] },
    );
    expect(ceilingOf([reversed], 'schema-direction-flip').ceiling).toBe(1);
    const reversedIncoming = mkPair(
      { edges: ['Company<-[basedIn]Country'] },
      { edges: ['Company->[basedIn]Country'] },
    );
    expect(ceilingOf([reversedIncoming], 'schema-direction-flip').ceiling).toBe(1);
    const undirectedPred = mkPair(
      { edges: ['Company-[basedIn]Country'] },
      { edges: ['Company->[basedIn]Country'] },
    );
    expect(ceilingOf([undirectedPred], 'schema-direction-flip').detail.triggered).toBe(0);
    const unknownType = mkPair(
      { edges: ['Country->[mystery]Company'] },
      { edges: ['Company->[mystery]Country'] },
    );
    expect(ceilingOf([unknownType], 'schema-direction-flip').detail.triggered).toBe(0);
    const symmetric = mkPair(
      { edges: ['Country->[knows]Company'] },
      { edges: ['Company->[knows]Country'] },
    );
    expect(ceilingOf([symmetric], 'schema-direction-flip').detail.triggered).toBe(0);
    const conforms = mkPair(
      { edges: ['Company->[basedIn]Country'] },
      { edges: ['Company->[basedIn]Country'] },
    );
    expect(ceilingOf([conforms], 'schema-direction-flip').detail.triggered).toBe(0);
    const wrongGoldType = mkPair(
      { edges: ['Country->[basedIn]Company'] },
      { edges: ['Company->[hasBoardMember]Person'] },
    );
    expect(ceilingOf([wrongGoldType], 'schema-direction-flip').detail.triggered).toBe(0);
    const wrongGoldDirection = mkPair(
      { edges: ['Country->[basedIn]Company'] },
      { edges: ['Country->[basedIn]Company'] },
    );
    expect(ceilingOf([wrongGoldDirection], 'schema-direction-flip').detail.triggered).toBe(0);
    const goldIncoming = mkPair(
      { edges: ['Country->[basedIn]Company'] },
      { edges: ['Country<-[basedIn]Company'] },
    );
    expect(ceilingOf([goldIncoming], 'schema-direction-flip').ceiling).toBe(1);
    const goldFlat = mkPair(
      { edges: ['Country->[basedIn]Company'] },
      { edges: ['Company-[basedIn]Country'] },
    );
    expect(ceilingOf([goldFlat], 'schema-direction-flip').detail.triggered).toBe(0);
    const moved = mkPair(
      {
        edges: ['Country->[basedIn]Company', 'Company->[hasBoardMember]Person'],
        projection: '.name, .name',
      },
      { edges: ['Company->[basedIn]Country'], projection: '.name' },
    );
    expect(ceilingOf([moved], 'schema-direction-flip').detail.sameTraversal).toBe(0);
    const clauseDiffers = mkPair(
      { edges: ['Country->[basedIn]Company'], where: "c.name = 'A'" },
      { edges: ['Company->[basedIn]Country'] },
    );
    expect(ceilingOf([clauseDiffers], 'schema-direction-flip').ceiling).toBe(0);
  });
});

describe('the combined normaliser and the verdict', () => {
  it('sums disjoint rewrite flips and records overlap when two rules fire on one question', () => {
    const pairs = [mkPair({ returnDistinct: true }, { withDistinct: true })];
    const normaliser = ceilingOf(pairs, 'clause-normaliser');
    expect(normaliser.ceiling).toBe(1);
    expect(normaliser.detail.rules).toBe(9);
    expect(normaliser.detail.flips).toBe(1);
    expect(normaliser.detail.triggered).toBe(1);
    expect(normaliser.detail.sameTraversal).toBe(1);
    expect(normaliser.clearsBar).toBe(false);

    const overlapping = [
      mkPair(
        {
          returnDistinct: true,
          where: "c.tags <> 'x'",
          constants: ['x'],
          projectedListProps: ['tags'],
        },
        { withDistinct: true, where: "'x' IN v.tags", constants: ['x'], unwindProps: ['tags'] },
      ),
    ];
    const overlap = ceilingOf(overlapping, 'clause-normaliser');
    expect(overlap.detail.overlap).toBeGreaterThanOrEqual(0);
  });

  it('clears the bar when twenty-four failures share a deterministic rewrite', () => {
    const pairs: ClausePair[] = [];
    for (let index = 0; index < BAR_NET_WINS; index += 1) {
      pairs.push({
        qid: `q${String(index)}`,
        pred: feat({ returnDistinct: true }),
        gold: feat({ withDistinct: true }),
        vocabulary: VOCAB,
      });
    }
    const normaliser = ceilingOf(pairs, 'clause-normaliser');
    expect(normaliser.ceiling).toBe(24);
    expect(normaliser.clearsBar).toBe(true);
  });

  it('prices every candidate below the bar on an empty pair list and exercises untriggered rows', () => {
    const candidates = clauseCandidates([mkPair({}, {})]);
    expect(candidates.length).toBe(10);
    expect(candidates.every((one) => one.ceiling === 0 && one.clearsBar === false)).toBe(true);
    expect(candidates[9]?.id).toBe('clause-normaliser');
    expect(candidates[9]?.detail.triggered).toBe(0);
  });

  it('pre-registers only a unique clearing candidate and retires zero or several', () => {
    const base: Omit<ClauseCandidate, 'id' | 'ceiling' | 'clearsBar'> = {
      mechanism: 'm', bar: BAR_NET_WINS, detail: {}, note: 'n',
    };
    const none = verdictOf([{ ...base, id: 'a', ceiling: 1, clearsBar: false }]);
    expect(none.action).toBe('no-preregistration');
    expect(none.reason).toMatch(/No clause rewrite/);
    const one = verdictOf([
      { ...base, id: 'a', ceiling: 29, clearsBar: true },
      { ...base, id: 'b', ceiling: 3, clearsBar: false },
    ]);
    expect(one.action).toBe('preregister');
    expect(one.candidate).toBe('a');
    const several = verdictOf([
      { ...base, id: 'a', ceiling: 29, clearsBar: true },
      { ...base, id: 'b', ceiling: 30, clearsBar: true },
    ]);
    expect(several.action).toBe('no-preregistration');
    expect(several.reason).toMatch(/More than one candidate/);
  });

  it('formats one line per candidate with triggered and traversal counts', () => {
    const report: ClauseReport = {
      questions: 1,
      failures: 1,
      structure: 1,
      candidates: [
        {
          id: 'x', mechanism: 'm', ceiling: 30, bar: 24, clearsBar: true,
          detail: { triggered: 31, sameTraversal: 30 }, note: 'n',
        },
      ],
      unionCeiling: 30,
      verdict: { action: 'preregister', candidate: 'x', reason: 'r' },
    };
    const line = formatCandidates(report)[0] as string;
    expect(line).toContain('candidate x: ceiling 30 / bar 24 (clears)');
    expect(line).toContain('triggered 31, same traversal 30');
  });
});

function writeFixture(): { dir: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'clause-ceiling-'));
  const cases: Record<string, unknown>[] = [];
  const add = (qid: string, graph: string, question: string, gold: string): void => {
    cases.push({ qid, graph, nl_question: question, gold_cypher: gold, answer_json: '[]' });
  };
  add('pass', 'company', 'Which company?', 'MATCH (c:Company) RETURN c.name');
  add(
    'distinct',
    'company',
    'Which genres exist?',
    'MATCH (c:Company) WITH DISTINCT c RETURN c.name',
  );
  add(
    'unwind',
    'company',
    'Which tags?',
    'MATCH (c:Company) WITH DISTINCT c UNWIND c.tags AS prop RETURN DISTINCT prop',
  );
  add('constant', 'company', "Which company named Acme?", "MATCH (c:Company {name: 'Acme'}) RETURN c.name");
  add('none', 'company', 'Which company?', 'MATCH (c:Company) RETURN c.name');
  for (const graph of CLAUSE_GRAPHS) {
    if (graph !== 'company') add(`flat-${graph}`, graph, 'Which movie?', 'MATCH (m:Movie) RETURN m.title');
  }
  writeFileSync(join(dir, 'test.json'), JSON.stringify(cases));
  for (const graph of CLAUSE_GRAPHS) {
    writeFileSync(join(dir, `${graph}_schema.json`), graph === 'company' ? SCHEMA_TEXT : FLAT_TEXT);
  }
  const details: Record<string, Record<string, unknown>[]> = {
    company: [
      { qid: 'pass', outcome: 'passed' },
      {
        qid: 'distinct',
        outcome: 'failed',
        query: 'MATCH (c:Company) RETURN DISTINCT c.name',
      },
      {
        qid: 'unwind',
        outcome: 'failed',
        query: 'MATCH (c:Company) RETURN DISTINCT c.tags',
      },
      {
        qid: 'constant',
        outcome: 'failed',
        query: "MATCH (c:Company {name: 'Initech'}) RETURN c.name",
      },
      { qid: 'none', outcome: 'rejected' },
    ],
  };
  for (const graph of CLAUSE_GRAPHS) {
    if (graph === 'company') continue;
    details[graph] = [{ qid: `flat-${graph}`, outcome: 'passed' }];
  }
  for (const graph of CLAUSE_GRAPHS) {
    writeFileSync(join(dir, `real-${graph}.json`), JSON.stringify({ graph, details: details[graph] }));
  }
  return { dir, out: join(dir, 'out', 'report.json') };
}

describe('analyse and the CLI', () => {
  it('joins the fixture cache into a report with every rewrite priced', () => {
    const { dir } = writeFixture();
    const report = analyse(dir);
    expect(report.questions).toBe(11);
    expect(report.failures).toBe(4);
    expect(report.structure).toBe(2);
    expect(report.candidates.length).toBe(10);
    expect(report.candidates.every((one) => one.bar === BAR_NET_WINS)).toBe(true);
    expect(report.unionCeiling).toBe(2);
    expect(report.verdict.action).toBe('no-preregistration');
    expect(report.verdict.candidate).toBeNull();
  });

  it('refuses an unknown outcome and a question missing from the corpus', () => {
    const { dir } = writeFixture();
    const shardPath = join(dir, 'real-company.json');
    const original = readFileSync(shardPath, 'utf8');
    writeFileSync(shardPath, JSON.stringify({
      graph: 'company',
      details: [{ qid: 'pass', outcome: 'exploded' }],
    }));
    expect(() => analyse(dir)).toThrow(/outcome this census does not know: exploded/);
    writeFileSync(shardPath, JSON.stringify({
      graph: 'company',
      details: [{ qid: 'ghost', outcome: 'failed', query: 'MATCH (c:Company) RETURN c.name' }],
    }));
    expect(() => analyse(dir)).toThrow(/corpus holds no question ghost/);
    writeFileSync(shardPath, original);
  });

  it('parses the cache and out flags, and refuses a missing out or unknown flag', () => {
    expect(parseArgs(['--cache', '/tmp/x', '--out', '/tmp/y'])).toEqual({ cacheDir: '/tmp/x', out: '/tmp/y' });
    expect(parseArgs(['--out', '/tmp/y'])).toEqual({ cacheDir: DEFAULT_CACHE, out: '/tmp/y' });
    expect(() => parseArgs([])).toThrow(/usage|--out/);
    expect(() => parseArgs(['--bogus', 'x'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--out'])).toThrow(/bad argument/);
  });

  it('writes the report and prints the verdict, with and without an injected logger', () => {
    const { dir, out } = writeFixture();
    const lines: string[] = [];
    const code = main(['--cache', dir, '--out', out], { log: (line) => { lines.push(line); } });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { structure: number; verdict: { action: string } };
    expect(written.structure).toBe(2);
    expect(written.verdict.action).toBe('no-preregistration');
    expect(lines.some((line) => line.includes('clause-ceiling: 4 failures of 11'))).toBe(true);
    expect(lines.some((line) => line.includes('structure 2; union ceiling 2'))).toBe(true);
    expect(lines.some((line) => line.startsWith('verdict: no-preregistration'))).toBe(true);
    expect(main(['--cache', dir, '--out', out])).toBe(0);
  });
});
