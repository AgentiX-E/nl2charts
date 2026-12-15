/**
 * The residual axis inventory: what a zero-call edit keeps of the row-count and values failures.
 *
 * The fixture graph has five pets with kinds that exercise case folding (`Cat`, `DOG`) and
 * duplicates (`cat` twice), so a DISTINCT edit changes the row count and a literal edit changes a
 * filter's match. The tests pin the text edits, the classes, the deterministic rules, the four
 * gold-reading ceilings, the decision on both branches, the digest refusal and the CLI output.
 */
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RESIDUAL_BUCKETS,
  RESIDUAL_CLASSES,
  RESIDUAL_RULES,
  addDistinct,
  alignDistinct,
  classifyResidual,
  describeResidualGap,
  dropCountDistinct,
  dropDistinct,
  hasAggregate,
  hasCountDistinct,
  hasDistinct,
  hasGroupBy,
  hasOrderBy,
  main,
  runResidualGap,
  selectKeywordSpan,
} from '../eval/text2sparql/residual-gap.js';

const TTL = `
<http://valuenet/ontop/pets/p1> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "cat" ;
    <http://valuenet/ontop/pets#age> 2 .
<http://valuenet/ontop/pets/p2> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "dog" ;
    <http://valuenet/ontop/pets#age> 5 .
<http://valuenet/ontop/pets/p3> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "cat" ;
    <http://valuenet/ontop/pets#age> 4 .
<http://valuenet/ontop/pets/p4> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "Cat" ;
    <http://valuenet/ontop/pets#age> 7 .
<http://valuenet/ontop/pets/p5> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "DOG" ;
    <http://valuenet/ontop/pets#age> 9 .
`;

const PATTERN = '{ ?p a :pets . ?p :pets\\#kind ?kind . }';
const BASE = `select ?kind where ${PATTERN}`;
const LIMIT2 = `${BASE} limit 2`;
const FILTER_DOG = `select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "dog") }`;
const FILTER_DOG_UPPER = `select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "DOG") }`;
const FILTER_CAT_UPPER = `select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "Cat") }`;
const FILTER_NOT_DOG = `select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind != "DOG") }`;
const DISTINCT_NOT_CAT = `select distinct ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind != "Cat") }`;
const COUNT_ALL = `select (count(?kind) as ?n) where ${PATTERN}`;
const COUNT_DISTINCT = `select (count(distinct ?kind) as ?n) where ${PATTERN}`;
const AGE_GOLD = 'select ?age where { ?p a :pets . ?p :pets\\#age ?age . FILTER(?age = 5) }';
const AGE_ANSWER = 'select ?age where { ?p a :pets . ?p :pets\\#age ?age . FILTER(?age = 4) }';

describe('the text edits', () => {
  it('finds the SELECT keyword even after a PREFIX header and refuses queries without one', () => {
    const query = 'PREFIX : <http://ex/>\nselect ?x where { ?x :p ?y }';
    const span = selectKeywordSpan(query);
    expect(span).toBeDefined();
    expect(query.slice(span?.start, span?.end)).toBe('select');
    expect(selectKeywordSpan('ask { ?s :p ?o }')).toBeUndefined();
    expect(selectKeywordSpan('construct { ?s ?p ?o } where { ?s ?p ?o }')).toBeUndefined();
  });

  it('detects, adds and drops a SELECT DISTINCT modifier', () => {
    expect(hasDistinct('select distinct ?x where { ?x :p ?y }')).toBe(true);
    expect(hasDistinct('select  DISTINCT  ?x where { ?x :p ?y }')).toBe(true);
    expect(hasDistinct(BASE)).toBe(false);
    expect(hasDistinct(COUNT_DISTINCT)).toBe(false);
    expect(hasDistinct('ask { ?s :p ?o }')).toBe(false);
    expect(addDistinct(BASE)).toBe(`select distinct ?kind where ${PATTERN}`);
    expect(addDistinct('select distinct ?x where { ?x :p ?y }')).toBeUndefined();
    expect(addDistinct('ask { ?s :p ?o }')).toBeUndefined();
    expect(dropDistinct('select distinct ?x where { ?x :p ?y }')).toBe('select ?x where { ?x :p ?y }');
    expect(dropDistinct('select  DISTINCT  ?x where { ?x :p ?y }')).toBe('select ?x where { ?x :p ?y }');
    expect(dropDistinct(BASE)).toBeUndefined();
    expect(dropDistinct('ask { ?s :p ?o }')).toBeUndefined();
  });

  it('detects aggregate calls and COUNT(DISTINCT ...) only inside syntax', () => {
    expect(hasAggregate(COUNT_ALL)).toBe(true);
    expect(hasAggregate('select (sum(?x) as ?s) (avg(?x) as ?a) where { ?s :p ?x }')).toBe(true);
    expect(hasAggregate(BASE)).toBe(false);
    expect(hasAggregate('select ?count where { ?s :p ?count }')).toBe(false);
    expect(hasAggregate('select ?x where { ?s :p ?x . FILTER(?x = "count(") }')).toBe(false);
    expect(hasCountDistinct(COUNT_DISTINCT)).toBe(true);
    expect(hasCountDistinct('select (COUNT(  DISTINCT ?x) as ?n) where { ?s :p ?x }')).toBe(true);
    expect(hasCountDistinct(COUNT_ALL)).toBe(false);
    expect(hasCountDistinct('select ?x where { ?s :p ?x . FILTER(?x = "count(distinct") }')).toBe(false);
  });

  it('drops the DISTINCT inside COUNT(DISTINCT ...), all occurrences, and refuses absent ones', () => {
    expect(dropCountDistinct(COUNT_DISTINCT)).toBe(COUNT_ALL);
    expect(dropCountDistinct('select (COUNT( DISTINCT ?x) as ?n) where { ?s :p ?x }')).toBe(
      'select (COUNT(?x) as ?n) where { ?s :p ?x }',
    );
    expect(dropCountDistinct('select (count(distinct ?x) as ?a) (count(distinct ?y) as ?b) where { ?s :p ?x }')).toBe(
      'select (count(?x) as ?a) (count(?y) as ?b) where { ?s :p ?x }',
    );
    expect(dropCountDistinct(COUNT_ALL)).toBeUndefined();
    expect(dropCountDistinct(BASE)).toBeUndefined();
  });

  it('reads GROUP BY and ORDER BY from the tail after the graph pattern', () => {
    expect(hasGroupBy(`select ?kind (count(?p) as ?n) where ${PATTERN} group by ?kind`)).toBe(true);
    expect(hasGroupBy(BASE)).toBe(false);
    expect(hasGroupBy('select ?x where { ?s :p ?x . FILTER(?x = "group by") }')).toBe(false);
    expect(hasOrderBy(`${BASE} order by ?kind`)).toBe(true);
    expect(hasOrderBy(BASE)).toBe(false);
    expect(hasOrderBy('select ?x where { ?s :p ?x . FILTER(?x = "order by") }')).toBe(false);
    expect(hasGroupBy('select ?x { ?s :p ?x }')).toBe(false);
    expect(hasOrderBy('select ?x { ?s :p ?x }')).toBe(false);
    expect(hasGroupBy('select ?x')).toBe(false);
    expect(hasOrderBy('select ?x')).toBe(false);
  });

  it('aligns DISTINCT to the gold or returns undefined when both agree', () => {
    expect(alignDistinct(BASE, DISTINCT_NOT_CAT)).toBe(`select distinct ?kind where ${PATTERN}`);
    expect(alignDistinct('select distinct ?x where { ?x :p ?y }', BASE)).toBe('select ?x where { ?x :p ?y }');
    expect(alignDistinct(BASE, BASE)).toBeUndefined();
    expect(alignDistinct('ask { ?s :p ?o }', 'ask { ?s :p ?o }')).toBeUndefined();
  });

  it('assigns one class by first matching feature', () => {
    expect(classifyResidual(LIMIT2, BASE, 'q')).toBe('limit');
    expect(classifyResidual(BASE, LIMIT2, 'q')).toBe('limit');
    expect(classifyResidual(BASE, DISTINCT_NOT_CAT, 'q')).toBe('distinct');
    expect(classifyResidual(BASE, COUNT_ALL, 'q')).toBe('aggregate-missing');
    expect(classifyResidual(COUNT_ALL, BASE, 'q')).toBe('aggregate-extra');
    expect(classifyResidual(COUNT_DISTINCT, COUNT_ALL, 'q')).toBe('count-distinct');
    expect(classifyResidual(
      `select ?kind (count(?p) as ?n) where ${PATTERN}`,
      `select ?kind (count(?p) as ?n) where ${PATTERN} group by ?kind`,
      'q',
    )).toBe('grouping');
    expect(classifyResidual(BASE, `${BASE} order by ?kind`, 'q')).toBe('ordering');
    expect(classifyResidual(FILTER_DOG_UPPER, FILTER_DOG, 'q')).toBe('literal-case');
    expect(classifyResidual(FILTER_CAT_UPPER, FILTER_DOG, 'q')).toBe('literal-missing');
    expect(classifyResidual(
      'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . }',
      'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . ?p :pets\\#age ?a . }',
      'q',
    )).toBe('predicate-subset');
    expect(classifyResidual(
      'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . ?p :pets\\#age ?a . }',
      'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . }',
      'q',
    )).toBe('predicate-superset');
    expect(classifyResidual(
      'select ?age where { ?p a :pets . ?p :pets\\#age ?age . }',
      'select ?age where { ?p a :pets . ?p :pets\\#kind ?age . }',
      'q',
    )).toBe('predicate-mixed');
    expect(classifyResidual(BASE, BASE, 'q')).toBe('other-structure');
  });
});

describe('runResidualGap', () => {
  function archive(): { dir: string; kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-residual-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    writeFileSync(join(kgDir, 'broken.ttl'), 'this is not turtle at all\n');
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'pets', question: 'equal base', query: BASE },
      { kg_name: 'pets', question: 'equal dog', query: FILTER_DOG },
      { kg_name: 'pets', question: 'equal dog upper', query: FILTER_DOG_UPPER },
      { kg_name: 'pets', question: 'equal limited', query: LIMIT2 },
      { kg_name: 'pets', question: 'equal distinct', query: DISTINCT_NOT_CAT },
      { kg_name: 'pets', question: 'rc limit', query: BASE },
      { kg_name: 'pets', question: 'rc distinct', query: DISTINCT_NOT_CAT },
      { kg_name: 'pets', question: 'rc aggregate missing', query: COUNT_ALL },
      { kg_name: 'pets', question: 'rc aggregate extra', query: BASE },
      { kg_name: 'pets', question: 'values literal case', query: FILTER_DOG },
      { kg_name: 'pets', question: 'values literal missing', query: FILTER_DOG },
      { kg_name: 'pets', question: 'values other structure', query: AGE_GOLD },
      { kg_name: 'pets', question: 'values count distinct', query: COUNT_ALL },
      { kg_name: 'pets', question: 'values count distinct two', query: COUNT_ALL },
      { kg_name: 'pets', question: 'rc ceiling limit', query: LIMIT2 },
      { kg_name: 'pets', question: 'no prediction', query: BASE },
      { kg_name: 'pets', question: 'empty prediction', query: BASE },
      { kg_name: 'broken', question: 'unreadable graph', query: BASE },
      { kg_name: 'absent', question: 'missing graph', query: BASE },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'equal base', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'equal dog', predicted_sparql: FILTER_DOG },
      { db_id: 'pets', natural_language_question: 'equal dog upper', predicted_sparql: FILTER_DOG_UPPER },
      { db_id: 'pets', natural_language_question: 'equal limited', predicted_sparql: LIMIT2 },
      { db_id: 'pets', natural_language_question: 'equal distinct', predicted_sparql: DISTINCT_NOT_CAT },
      { db_id: 'pets', natural_language_question: 'rc limit', predicted_sparql: LIMIT2 },
      { db_id: 'pets', natural_language_question: 'rc distinct', predicted_sparql: FILTER_NOT_DOG },
      { db_id: 'pets', natural_language_question: 'rc aggregate missing', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'rc aggregate extra', predicted_sparql: COUNT_ALL },
      { db_id: 'pets', natural_language_question: 'values literal case', predicted_sparql: FILTER_DOG_UPPER },
      { db_id: 'pets', natural_language_question: 'values literal missing', predicted_sparql: FILTER_CAT_UPPER },
      { db_id: 'pets', natural_language_question: 'values other structure', predicted_sparql: AGE_ANSWER },
      { db_id: 'pets', natural_language_question: 'values count distinct', predicted_sparql: COUNT_DISTINCT },
      { db_id: 'pets', natural_language_question: 'values count distinct two', predicted_sparql: COUNT_DISTINCT },
      { db_id: 'pets', natural_language_question: 'rc ceiling limit', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'empty prediction', predicted_sparql: '' },
      { db_id: 'broken', natural_language_question: 'unreadable graph', predicted_sparql: BASE },
      { db_id: 'absent', natural_language_question: 'missing graph', predicted_sparql: BASE },
    ]));
    return { dir, kgDir, corpus, answers };
  }

  it('prices the deterministic edits, the classes and the gold-reading ceilings on one replay', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runResidualGap({ kgDir, corpus, answers, samples: 0 });
    expect(report.asked).toBe(19);
    expect(report.scored).toBe(15);
    expect(report.baseline['no-query']).toBe(2);
    expect(report.baseline.equal).toBe(5);
    expect(report.baseline['row-count-differs']).toBe(5);
    expect(report.baseline['values-differ']).toBe(5);
    expect(report.target).toEqual({ 'row-count-differs': 5, 'values-differ': 5 });
    expect(report.classes).toEqual({
      limit: 2,
      distinct: 1,
      'aggregate-missing': 1,
      'aggregate-extra': 1,
      'count-distinct': 2,
      grouping: 0,
      ordering: 0,
      'literal-case': 1,
      'literal-missing': 1,
      'predicate-subset': 0,
      'predicate-superset': 0,
      'predicate-mixed': 0,
      'other-structure': 1,
    });
    expect(report.classesByBucket['row-count-differs']).toEqual({
      limit: 2,
      distinct: 1,
      'aggregate-missing': 1,
      'aggregate-extra': 1,
      'count-distinct': 0,
      grouping: 0,
      ordering: 0,
      'literal-case': 0,
      'literal-missing': 0,
      'predicate-subset': 0,
      'predicate-superset': 0,
      'predicate-mixed': 0,
      'other-structure': 0,
    });
    expect(report.classesByBucket['values-differ']).toEqual({
      limit: 0,
      distinct: 0,
      'aggregate-missing': 0,
      'aggregate-extra': 0,
      'count-distinct': 2,
      grouping: 0,
      ordering: 0,
      'literal-case': 1,
      'literal-missing': 1,
      'predicate-subset': 0,
      'predicate-superset': 0,
      'predicate-mixed': 0,
      'other-structure': 1,
    });
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule.get('drop-limit')).toMatchObject({ kind: 'deterministic', changed: 2, wins: 1, losses: 1 });
    expect(byRule.get('drop-limit')?.winsByBaseline).toEqual({ 'row-count-differs': 1 });
    expect(byRule.get('lowercase-literals')).toMatchObject({ changed: 5, wins: 1, losses: 2 });
    expect(byRule.get('lowercase-literals')?.winsByBaseline).toEqual({ 'values-differ': 1 });
    expect(byRule.get('add-distinct')).toMatchObject({ kind: 'deterministic', wins: 0, losses: 1 });
    expect(byRule.get('drop-distinct')).toMatchObject({ kind: 'deterministic', changed: 1, wins: 0, losses: 1 });
    expect(byRule.get('drop-count-distinct')).toMatchObject({ kind: 'deterministic', changed: 2, wins: 2, losses: 0 });
    expect(byRule.get('drop-count-distinct')?.winsByBaseline).toEqual({ 'values-differ': 2 });
    expect(byRule.get('oracle-gold-limit')).toMatchObject({ kind: 'ceiling', changed: 2, wins: 2, losses: 0 });
    expect(byRule.get('oracle-gold-distinct')).toMatchObject({ kind: 'ceiling', changed: 1, wins: 0, losses: 0 });
    expect(byRule.get('oracle-gold-literals')).toMatchObject({ kind: 'ceiling', changed: 3, wins: 2, losses: 0 });
    expect(byRule.get('oracle-gold-pattern')).toMatchObject({ kind: 'ceiling', changed: 4, wins: 3, losses: 0 });
    expect(report.decision).toEqual({
      bar: 1,
      bestRule: 'drop-count-distinct',
      bestWins: 2,
      bestLosses: 0,
      closes: false,
    });
  });

  it('closes an axis whose deterministic rules win nothing on the first slice', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runResidualGap({ kgDir, corpus, answers, samples: 0, limit: 5, statementMs: 5000 });
    expect(report.asked).toBe(5);
    expect(report.target).toEqual({});
    expect(report.decision.bar).toBe(1);
    expect(report.decision.bestWins).toBe(0);
    expect(report.decision.closes).toBe(true);
  });

  it('falls back to the first deterministic rule when no edit changes anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-residual-quiet-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'pets', question: 'quiet', query: FILTER_DOG }]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'quiet', predicted_sparql: FILTER_DOG },
    ]));
    const report = await runResidualGap({ kgDir, corpus, answers, samples: 0 });
    expect(report.target).toEqual({});
    expect(report.rules.every((entry) => entry.wins === 0 && entry.losses === 0)).toBe(true);
    expect(report.decision).toEqual({ bar: 1, bestRule: 'drop-limit', bestWins: 0, bestLosses: 0, closes: true });
  });

  it('refuses an answer file whose digest is not the expected one and accepts the right digest', async () => {
    const { kgDir, corpus, answers } = archive();
    const digest = createHash('sha256').update(readFileSync(answers)).digest('hex');
    await expect(runResidualGap({ kgDir, corpus, answers, samples: 0, expectDigest: '0'.repeat(64) }))
      .rejects.toThrow(/not the answer file/);
    const report = await runResidualGap({ kgDir, corpus, answers, samples: 0, expectDigest: digest, limit: 1 });
    expect(report.asked).toBe(1);
    expect(report.scored).toBe(1);
  });

  it('prints the report and writes the JSON when --out is given', async () => {
    const { dir, kgDir, corpus, answers } = archive();
    const out = join(dir, 'out.json');
    const lines: string[] = [];
    const code = await main([
      '--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--samples', '0', '--out', out,
    ], { log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines[0]).toContain('residual-gap: 19 asked, 15 replayed');
    expect(lines[0]).toContain('row-count-differs 5, values-differ 5');
    expect(lines[0]).toContain('classes: limit 2, distinct 1');
    expect(lines.join('\n')).toContain('decision: bar 1');
    expect(lines.join('\n')).toContain('bar met; a paired arm may be dispatched');
    expect(JSON.parse(readFileSync(out, 'utf8')).scored).toBe(15);
  });

  it('describes a report whose rules won nothing and prints the closing sentence', () => {
    const emptyClasses = RESIDUAL_CLASSES.reduce(
      (acc, name) => ({ ...acc, [name]: 0 }),
      {} as Record<(typeof RESIDUAL_CLASSES)[number], number>,
    );
    const report = {
      corpus: 'c',
      answers: 'a',
      answersDigest: { algorithm: 'sha256' as const, hex: '0'.repeat(64), bytes: 1 },
      asked: 100,
      scored: 100,
      baseline: {},
      target: { 'row-count-differs': 3, 'values-differ': 2 },
      classes: emptyClasses,
      classesByBucket: { 'row-count-differs': emptyClasses, 'values-differ': emptyClasses },
      rules: RESIDUAL_RULES.map(({ rule, kind }) => ({ rule, kind, changed: 0, wins: 0, losses: 1, winsByBaseline: {} })),
      decision: { bar: 1, bestRule: 'drop-limit', bestWins: 0, bestLosses: 1, closes: true },
    };
    const lines = describeResidualGap(report);
    expect(lines).toHaveLength(RESIDUAL_RULES.length + 2);
    expect(lines[0]).toContain('limit 0, distinct 0');
    expect(lines[RESIDUAL_RULES.length + 1]).toContain('axis closes without spend');
    expect(RESIDUAL_BUCKETS).toEqual(['row-count-differs', 'values-differ']);
    expect(RESIDUAL_CLASSES[0]).toBe('limit');
  });

  it('logs to the console by default', async () => {
    const { kgDir, corpus, answers } = archive();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await main(['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--samples', '0', '--limit', '1']);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
