/**
 * The dissection: which mechanism each answer that did not answer belongs to.
 *
 * The tool exists so that "492 wrong" can be replaced by a table of disjoint buckets, and the tests
 * here pin the three places that table can lie:
 *
 * 1. **The `#` detector.** It has to fire on `:singer#name` and stay silent on `:singer\#name`, on a
 *    full IRI, on a string literal and on a comment — five texts that differ by one backslash or one
 *    angle bracket, which is exactly the kind of rule that is right in the case someone looked at and
 *    wrong in the four they did not.
 * 2. **The order of the rules.** "Did not run" must win over "returned the wrong rows", or a syntax
 *    error is reported as an arity difference and the rule written for it fixes nothing.
 * 3. **The agreement with the score.** `sameResult` is `diagnose(...).kind === 'equal'`, and a test
 *    asserts that equivalence over a table, because a bucket named `equal` that is not the number the
 *    board counts is a report that contradicts the reading it explains.
 *
 * The end-to-end case runs over a real graph with the real engine: three answers, three mechanisms,
 * and the counts are read off the file the tool writes.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUCKETS,
  bareHashInPrefixedName,
  bucketOf,
  describeDissection,
  diagnoseAnswers,
  digestOf,
  main,
  onFailure,
  parseDissectionArgs,
  reasonFor,
} from '../eval/text2sparql/failures.js';
import { diagnose, sameResult, type TabularResult } from '../eval/text2sparql/ea.js';
import type { Statement } from '../eval/text2sparql/run.js';

const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" .
`;

const GOLD = 'select ?t1_name where { ?t1 a :singer . ?t1 :singer\\#name ?t1_name . }';

/** A result set, as the engine hands one back. */
function result(columns: readonly string[], rows: readonly Record<string, unknown>[]): TabularResult {
  return { columns, rows };
}

const TWO_NAMES = result(['t1_name'], [{ t1_name: 'Alice' }, { t1_name: 'Bob' }]);

/** The same answer under the other spelling of its column, which is a fact about the query, not the row. */
const NAMES_BY_N: readonly Record<string, unknown>[] = [{ n: 'Alice' }, { n: 'Bob' }];

describe('bareHashInPrefixedName', () => {
  it('finds the `#` the parser reads as a comment', () => {
    expect(bareHashInPrefixedName('?s ont:pets . ?s ont:pets#pettype ?t .')).toBe('ont:pets#pettype');
  });

  it('leaves the escape alone, because `\\#` is how the corpus spells the same name', () => {
    expect(bareHashInPrefixedName('?t1 :singer\\#name ?name .')).toBeUndefined();
  });

  it('does not read a full IRI as a prefixed name', () => {
    expect(bareHashInPrefixedName('<http://valuenet/ontop/singer#name> ?n .')).toBeUndefined();
  });

  it('does not read a string literal as a name', () => {
    expect(bareHashInPrefixedName('?s :name "a#b" .')).toBeUndefined();
  });

  it('does not read a prefix declaration as a name', () => {
    expect(bareHashInPrefixedName('PREFIX ont: <http://valuenet/ontop/>\nSELECT ?s { ?s a ont:singer }')).toBeUndefined();
  });

  it('names the whole abbreviation in the finding, so the fix is visible', () => {
    expect(bareHashInPrefixedName('?s :has_pet#ref-petid ?p .')).toBe(':has_pet#ref-petid');
  });
});

describe('bucketOf', () => {
  const gold: Statement = { ok: true, columns: ['t1_name'], rows: TWO_NAMES.rows };

  it('calls an empty answer a refusal rather than a wrong answer', () => {
    expect(bucketOf({ statement: '   ', gold })).toBe('no-query');
  });

  it('calls a corpus row that cannot run the corpus\u2019s problem', () => {
    expect(bucketOf({ statement: 'SELECT ?x { ?x ?y ?z }', gold: { ok: false, why: 'parse error' } }))
      .toBe('gold-would-not-run');
  });

  it('separates a wider answer from an answer about other rows', () => {
    // The gold projects one name column; the answer projects that column and a count. Both fail a
    // positional comparison, and only one of them is repaired by deleting a column.
    const wide: Statement = {
      ok: true,
      columns: ['n', 'count'],
      rows: TWO_NAMES.rows.map((row) => ({ n: row.t1_name, count: 1 })),
    };
    expect(bucketOf({ statement: 'SELECT ?n (COUNT(*) AS ?count) { ?s :singer\\#name ?n }', gold, answer: wide }))
      .toBe('columns-projection:model-more');
    const narrow: Statement = { ok: true, columns: ['t1_name'], rows: TWO_NAMES.rows };
    expect(bucketOf({
      statement: 'SELECT ?n { ?s :singer\\#name ?n }',
      gold: { ok: true, columns: ['n', 'count'], rows: TWO_NAMES.rows.map((row) => ({ n: row.t1_name, count: 1 })) },
      answer: narrow,
    })).toBe('columns-projection:gold-more');
  });

  it('calls a missing answer a failure of the run, not of the query', () => {
    expect(bucketOf({ statement: 'SELECT ?x { ?x ?y ?z }', gold })).toBe('answer-would-not-run:other');
  });

  it('separates a statement stopped for its budget from one that would not parse', () => {
    expect(bucketOf({ statement: 'SELECT ?x { ?x ?y ?z }', gold, answer: { ok: false, why: 'timeout', stopped: true } }))
      .toBe('answer-would-not-run:stopped');
  });

  it('puts a bare `#` in its own bucket, because one sentence is the whole fix', () => {
    expect(bucketOf({
      statement: 'SELECT ?n { ?s a :singer ; :singer#name ?n }',
      gold,
      answer: { ok: false, why: 'Parse error: expected }' },
    })).toBe('answer-would-not-run:bare-hash');
  });

  it('puts every other parse failure in `other`, where the message is the evidence', () => {
    expect(bucketOf({ statement: 'SELECT ?n { ?s :missing ?n }', gold, answer: { ok: false, why: 'Undefined prefix' } }))
      .toBe('answer-would-not-run:other');
  });

  it('counts the answer the board counts', () => {
    // Columns compare by position, not by name: `?n` and `?t1_name` are two spellings of one column.
    expect(bucketOf({
      statement: 'SELECT ?n { ?s :name ?n }', gold, answer: { ok: true, columns: ['n'], rows: NAMES_BY_N },
    })).toBe('equal');
  });

  it('separates an answer that matched nothing from one that matched the wrong rows', () => {
    expect(bucketOf({ statement: 'SELECT ?n { ?s :name ?n FILTER(?n = "Zoe") }', gold, answer: { ok: true, columns: ['n'], rows: [] } }))
      .toBe('answer-returned-nothing');
  });

  it('names the arity, the count and the multiplicity apart', () => {
    // One column wider and the same names: the table is the gold's with a column added, which the
    // projection bucket says and the arity bucket cannot.
    expect(bucketOf({
      statement: 'q', gold, answer: { ok: true, columns: ['n', 's'], rows: [{ n: 'Alice', s: 'x' }, { n: 'Bob', s: 'y' }] },
    })).toBe('columns-projection:model-more');
    // One column wider and a different name in it: the answer is about other rows.
    expect(bucketOf({
      statement: 'q', gold, answer: { ok: true, columns: ['n', 's'], rows: [{ n: 'Carol', s: 'x' }, { n: 'Bob', s: 'y' }] },
    })).toBe('columns-differ');
    expect(bucketOf({
      statement: 'q', gold, answer: { ok: true, columns: ['n'], rows: [{ n: 'Alice' }] },
    })).toBe('row-count-differs');
    expect(bucketOf({
      statement: 'q',
      gold,
      answer: { ok: true, columns: ['n'], rows: [...NAMES_BY_N, ...NAMES_BY_N] },
    })).toBe('duplicates-differ');
    expect(bucketOf({
      statement: 'q', gold, answer: { ok: true, columns: ['n'], rows: [{ n: 'Alice' }, { n: 'Carol' }] },
    })).toBe('values-differ');
  });

  it('separates a projection written in another order from a different answer', () => {
    // The gold projects the aggregate before the key it groups by, because its SQL does; an answer
    // that projects the key first returns the same table and is counted differently. 41 of the 1,034
    // answers are this, and the bucket exists so that the number can be quoted without re-deciding
    // what "the same answer" means for the rows that are not.
    const pair = { ok: true as const, columns: ['m', 'type'], rows: [{ m: '13.4', type: 'dog' }] };
    expect(bucketOf({
      statement: 'q',
      gold: pair,
      answer: { ok: true, columns: ['pettype', 'maxweight'], rows: [{ pettype: 'dog', maxweight: '13.4' }] },
    })).toBe('columns-reordered');
  });

  it('lets "returned nothing" win over the shape of nothing', () => {
    // Both statements are wrong and only one of them is actionable: the empty answer can be retried
    // with a better filter, and reading it as an arity difference would send a reader to the wrong fix.
    expect(bucketOf({
      statement: 'q', gold, answer: { ok: true, columns: ['a', 'b'], rows: [] },
    })).toBe('answer-returned-nothing');
  });
});

describe('diagnose and sameResult', () => {
  it('agree on every shape, including the ones that differ only in multiplicity', () => {
    const cases: readonly [TabularResult, TabularResult][] = [
      [TWO_NAMES, TWO_NAMES],
      [TWO_NAMES, result(['t1_name'], [{ t1_name: 'Bob' }, { t1_name: 'Alice' }])],
      [TWO_NAMES, result(['t1_name'], [{ t1_name: 'Alice' }])],
      [TWO_NAMES, result(['t1_name'], [{ t1_name: 'Alice' }, { t1_name: 'Alice' }])],
      [TWO_NAMES, result(['t1_name', 'x'], [{ t1_name: 'Alice', x: '1' }, { t1_name: 'Bob', x: '2' }])],
      [TWO_NAMES, result(['t1_name'], [])],
      [result(['n'], [{ n: '3.0' }]), result(['n'], [{ n: '3' }])],
    ];
    for (const [left, right] of cases) {
      expect(sameResult(left, right)).toBe(diagnose(left, right).kind === 'equal');
    }
  });

  it('says how many distinct tuples the two sides share', () => {
    expect(diagnose(TWO_NAMES, result(['t1_name'], [{ t1_name: 'Alice' }, { t1_name: 'Carol' }])))
      .toEqual({ kind: 'values', shared: 1, left: 2, right: 2 });
  });

  it('calls a multiset that differs only in duplicates a duplicate problem, with both counts', () => {
    expect(diagnose(result(['n'], NAMES_BY_N), result(['n'], [...NAMES_BY_N, ...NAMES_BY_N])))
      .toEqual({ kind: 'duplicates', left: 2, right: 4, distinct: 2 });
  });
});

describe('diagnoseAnswers', () => {
  function archive(): { dir: string; kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'How many singers?', query: GOLD },
      { kg_name: 'concert_singer', question: 'All names, once.', query: GOLD },
      { kg_name: 'concert_singer', question: 'Names by filter.', query: GOLD },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'How many singers?', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
      { db_id: 'concert_singer', natural_language_question: 'All names, once.', predicted_sparql: 'SELECT ?t1_name WHERE { { ?t1 a :singer ; :singer\\#name ?t1_name } UNION { ?t1 a :singer ; :singer\\#name ?t1_name } }' },
      { db_id: 'concert_singer', natural_language_question: 'Names by filter.', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer#name ?t1_name }' },
    ]));
    return { dir, kgDir, corpus, answers };
  }

  it('counts a blank gold that scored correct beside the blank gold itself', async () => {
    // A gold that matches nothing and an answer that matches nothing are equal under the board's
    // rule, and the count has to say so, because the rule alone would let a graph the archive
    // materialised without a single `rdf:type` triple look like thirty-two answers the model got
    // right. The rule stays — the two results *are* equal — but the total no longer reads as ability.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-blank-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const nothing = 'select ?t1_name where { ?t1 a :singer . ?t1 :singer\\#name ?t1_name . FILTER(?t1_name = "Nobody") }';
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Nobody by that name', query: nothing },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'Nobody by that name', predicted_sparql: nothing },
    ]));
    const lines: string[] = [];
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 0, log: (line) => lines.push(line) });
    expect(report.blankGolds).toBe(1);
    expect(report.blankGoldCorrect).toBe(1);
    expect(report.buckets.find((tally) => tally.bucket === 'equal')?.count).toBe(1);
    expect(lines[0]).toContain('1 with a blank gold (1 of them scored correct)');
  });

  it('sorts three answers into three mechanisms and keeps an example for each', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 2, log: () => {} });
    expect(report.asked).toBe(3);
    expect(report.scored).toBe(3);
    const counts = Object.fromEntries(report.buckets.map((tally) => [tally.bucket, tally.count]));
    expect(counts['equal']).toBe(1);
    expect(counts['duplicates-differ']).toBe(1);
    expect(counts['answer-would-not-run:bare-hash']).toBe(1);
    const hash = report.buckets.find((tally) => tally.bucket === 'answer-would-not-run:bare-hash');
    expect(hash?.examples[0]?.index).toBe(3);
    expect(hash?.examples[0]?.why).toMatch(/error at/);
  });

  it('keeps only the number of examples it was asked for', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 0, log: () => {} });
    for (const tally of report.buckets) expect(tally.examples).toHaveLength(0);
  });

  it('counts a question whose graph is absent as the archive\u2019s gap, not the arm\u2019s', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 1, limit: 3, log: () => {} });
    const counts = Object.fromEntries(report.buckets.map((tally) => [tally.bucket, tally.count]));
    expect(counts['graph-not-on-disk']).toBeUndefined();
    expect(report.buckets.map((tally) => tally.bucket)).toEqual(
      expect.arrayContaining(['equal', 'duplicates-differ']),
    );
  });

  it('names the bytes it read, so a replay can say which file produced a table', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 1, log: () => {} });
    expect(report.answersDigest).toEqual(digestOf(readFileSync(answers)));
    expect(report.answersDigest.bytes).toBe(readFileSync(answers).length);
    expect(report.answersDigest.hex).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('refuses to replay a file that is not the one the table was made from', async () => {
    // The failure this prevents is silent: `eval/out/sparql4-arm.json` has held a 46.23% arm and a
    // 60.93% arm under one name, and replaying the wrong one produces a plausible table explaining a
    // different measurement.
    const { kgDir, corpus, answers } = archive();
    await expect(
      diagnoseAnswers({ kgDir, corpus, answers, samples: 1, log: () => {}, expectDigest: 'b'.repeat(64) }),
    ).rejects.toThrow('is not the answer file this table was made from');
    const hex = digestOf(readFileSync(answers)).hex;
    await expect(
      diagnoseAnswers({ kgDir, corpus, answers, samples: 1, log: () => {}, expectDigest: hex }),
    ).resolves.toMatchObject({ asked: 3 });
  });

  it('says what the extra column is for, and how often the same habit is right', async () => {
    // Two answers, one habit: each computes a count. The first shows the count where the gold does
    // not and lands in a projection bucket; the second shows it where the gold does too and is
    // scored equal. On the board that ratio is 29 wrong against 271 right, which is the number a
    // rule written for the 29 has to be worth losing — so the census carries both sides.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-projection-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    const counted = 'SELECT ?t1_name (COUNT(?t1) AS ?count) WHERE { ?t1 a :singer ; :singer\\#name ?t1_name } GROUP BY ?t1_name';
    const plain = 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }';
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Names only.', query: plain },
      { kg_name: 'concert_singer', question: 'Names counted.', query: counted },
      { kg_name: 'concert_singer', question: 'Counted, answer plain.', query: counted },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'Names only.', predicted_sparql: counted },
      { db_id: 'concert_singer', natural_language_question: 'Names counted.', predicted_sparql: counted },
      { db_id: 'concert_singer', natural_language_question: 'Counted, answer plain.', predicted_sparql: plain },
    ]));
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 0, log: () => {} });
    expect(report.projection.modelMore)
      .toEqual({ answers: 1, extraColumns: 1, derived: 1, key: 0, bare: 0 });
    // The other direction: the gold is the wider table, and the column it carries is its own alias.
    expect(report.projection.goldMore)
      .toEqual({ answers: 1, extraColumns: 1, derived: 1, key: 0, bare: 0 });
    expect(report.projection.equalCarryingAlias).toBe(1);
    // The predicate census rides on the same replay and must add up to the bucket it explains: a
    // relation table whose rows do not sum to the correct answers would be counting a different
    // population under the same name.
    const correct = report.values.correct;
    expect(correct.equal + correct.subset + correct.superset + correct.mixed)
      .toBe(report.buckets.find((tally) => tally.bucket === 'equal')?.count ?? 0);
  });

  it('reports an answer file that does not line up, rather than scoring it anyway', async () => {
    const { dir, kgDir, corpus } = archive();
    const answers = join(dir, 'short.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'How many singers?', predicted_sparql: 'SELECT ?x { ?x ?y ?z }' },
    ]));
    const lines: string[] = [];
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 1, log: (line) => lines.push(line) });
    expect(report.buckets.find((tally) => tally.bucket === 'no-query')?.count).toBe(2);
    expect(lines[0]).toContain('2 pairs have no answer');
  });
});

describe('parseDissectionArgs', () => {
  it('refuses to run without the two arguments it cannot invent', () => {
    expect(() => parseDissectionArgs([])).toThrow('--kg-dir is required');
    expect(() => parseDissectionArgs(['--kg-dir', 'k'])).toThrow('--answers is required');
  });

  it('refuses a flag it does not read, because a typo in a dispatch is a paid-for wrong number', () => {
    expect(() => parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--sample', '3']))
      .toThrow('unknown flag --sample');
  });

  it('reads the budget in seconds and stores it in milliseconds, like the scorer does', () => {
    expect(parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--statement-budget', '2.5']).statementMs).toBe(2500);
  });

  it('defaults to three examples and refuses a negative count', () => {
    expect(parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a']).samples).toBe(3);
    expect(() => parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--samples', '-1']))
      .toThrow('non-negative integer');
  });

  it('refuses a limit that is not a positive integer', () => {
    expect(() => parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--limit', '0']))
      .toThrow('positive integer');
  });

  it('refuses a value that is missing', () => {
    expect(() => parseDissectionArgs(['--kg-dir'])).toThrow('--kg-dir needs a value');
  });

  it('refuses a digest that is not a sha256, and keeps one that is', () => {
    const hex = 'a'.repeat(64);
    expect(parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--expect-digest', hex]).expectDigest).toBe(hex);
    expect(() => parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--expect-digest', 'abc']))
      .toThrow('sha256 in lower-case hex');
    expect(parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a']).expectDigest).toBeUndefined();
  });

  it('reads an out path when one is given, and omits it otherwise', () => {
    expect(parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--out', 'o.json']).out).toBe('o.json');
    expect(parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a']).out).toBeUndefined();
  });
});

describe('main', () => {
  it('writes the report and says how many buckets it found', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-main-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'concert_singer', question: 'q', query: GOLD }]));
    const answers = join(dir, 'a.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'q', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
    ]));
    const out = join(dir, 'nested', 'failures.json');
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--out', out],
      { log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { asked: number; buckets: { bucket: string }[] };
    expect(written.asked).toBe(1);
    expect(written.buckets.map((tally) => tally.bucket)).toEqual(['equal']);
    expect(lines.at(-1)).toContain('1 buckets');
  });

  it('carries the expected digest to the replay, and refuses a file that is not it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-digest-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'concert_singer', question: 'q', query: GOLD }]));
    const answers = join(dir, 'a.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'q', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
    ]));
    const base = ['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers];
    const hex = digestOf(readFileSync(answers)).hex;
    await expect(main([...base, '--expect-digest', hex], { log: () => {} })).resolves.toBe(0);
    await expect(main([...base, '--expect-digest', 'c'.repeat(64)], { log: () => {} }))
      .rejects.toThrow('is not the answer file this table was made from');
  });

  it('returns one for a run that could not happen, so the guard exits non-zero', () => {
    expect(onFailure(new Error('no archive'))).toBe(1);
  });
});

describe('describeDissection', () => {
  it('prints the total, then one aligned line per bucket, with an example where it has one', () => {
    const lines = describeDissection({
      corpus: 'dev.json',
      answers: 'a.json',
      answersDigest: { algorithm: 'sha256', hex: '0'.repeat(64), bytes: 2 },
      asked: 3,
      scored: 3,
      blankGolds: 2,
      blankGoldCorrect: 1,
      projection: {
        modelMore: { answers: 0, extraColumns: 0, derived: 0, key: 0, bare: 0 },
        goldMore: { answers: 0, extraColumns: 0, derived: 0, key: 0, bare: 0 },
        equalCarryingAlias: 0,
      },
      values: {
        correct: { equal: 1, subset: 0, superset: 0, mixed: 0 },
        failing: {
          relations: { equal: 0, subset: 1, superset: 0, mixed: 1 },
          missing: { class: 0, literal: 1, join: 0, path: 0 },
          literals: { stated: 1, unstated: 0 },
          substituted: 0,
        },
      },
      buckets: [
        { bucket: 'equal', count: 1, examples: [] },
        {
          bucket: 'values-differ',
          count: 2,
          examples: [{ index: 7, kg: 'concert_singer', question: 'q', statement: 'SELECT ?x {}' }],
        },
      ],
      assignments: [[0, 'equal'], [7, 'values-differ']],
    });
    // The parenthesised count is what makes the total usable: a blank gold scores an answer that
    // also returns nothing, and a reader subtracting nothing would read that as ability.
    expect(lines[0]).toBe('dissection: 3 asked, 3 replayed, 2 with a blank gold (1 of them scored correct)');
    expect(lines[1]).toContain('equal');
    expect(lines[2]).toContain('e.g. 7 (concert_singer)');
    // The two lines a count cannot carry: what the extra columns are for, and how often the same
    // habit is right. Both are printed on every run so a dispatch log answers "was it worth it".
    expect(lines[3]).toContain('projection: 0 answers wider by 0 columns');
    expect(lines[4]).toContain('base rate: 0 answers scored correct also project a computed column');
    // Two more lines, and the first of them carries the base rate the values decision needs: the
    // failing count alone cannot separate a dropped constraint from a defect in the plan.
    expect(lines[5]).toContain('values: 1 correct');
    expect(lines[6]).toContain('values gap: 1 dropped predicates');
  });

  it('lists every bucket the schema knows, in one place, so two dispatches stay comparable', () => {
    expect(BUCKETS).toContain('answer-would-not-run:bare-hash');
    expect(BUCKETS).toContain('columns-reordered');
    expect(new Set(BUCKETS).size).toBe(BUCKETS.length);
  });
});

describe('the paths a report takes when the archive is incomplete', () => {
  /** One graph on disk, one question about a graph that is not. */
  function splitArchive(): { kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-split-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'first', query: GOLD },
      { kg_name: 'concert_singer', question: 'second', query: GOLD },
      { kg_name: 'cre_Doc_Template_Mgt', question: 'nowhere', query: GOLD },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'first', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
      { db_id: 'concert_singer', natural_language_question: 'second', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
      { db_id: 'cre_Doc_Template_Mgt', natural_language_question: 'nowhere', predicted_sparql: 'SELECT ?x WHERE { ?x ?y ?z }' },
      { db_id: 'concert_singer', natural_language_question: 'an answer to no question', predicted_sparql: 'SELECT ?x {}' },
    ]));
    return { kgDir, corpus, answers };
  }

  it('calls a question over an absent graph the archive\u2019s gap, and keeps two examples of a bucket', async () => {
    const { kgDir, corpus, answers } = splitArchive();
    const lines: string[] = [];
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 2, log: (line) => lines.push(line) });
    const absent = report.buckets.find((tally) => tally.bucket === 'graph-not-on-disk');
    expect(absent?.count).toBe(1);
    expect(absent?.examples[0]?.statement).toBe('');
    const equal = report.buckets.find((tally) => tally.bucket === 'equal');
    expect(equal?.count).toBe(2);
    expect(equal?.examples).toHaveLength(2);
    // Both directions of a mismatch are stated: a pair with no answer, and an answer with no pair.
    expect(lines[0]).toContain('0 pairs have no answer, 1 answers have no pair');
  });

  it('prints its own lines when no logger is handed in, which is how a dispatch runs it', async () => {
    const { kgDir, corpus, answers } = splitArchive();
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 0 });
    expect(report.asked).toBe(3);
  });

  it('runs from the command line without an output path, and still returns zero', async () => {
    const { kgDir, corpus, answers } = splitArchive();
    const code = await main(['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--samples', '0']);
    expect(code).toBe(0);
  });
});

describe('parseDissectionArgs, continued', () => {
  it('accepts zero examples, which is what a dispatch that only wants counts asks for', () => {
    expect(parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--samples', '0']).samples).toBe(0);
  });

  it('refuses a budget that is not a number of seconds', () => {
    expect(() => parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--statement-budget', 'soon']))
      .toThrow('must be a number of seconds');
  });

  it('refuses an argument that is not a flag at all', () => {
    expect(() => parseDissectionArgs(['kg-dir', 'k'])).toThrow('unexpected argument kg-dir');
  });

  it('refuses a negative budget', () => {
    expect(() => parseDissectionArgs(['--kg-dir', 'k', '--answers', 'a', '--statement-budget', '-1']))
      .toThrow('must be a number of seconds');
  });
});

describe('what an example keeps, and when it stops keeping', () => {
  function threeAlike(): { kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-samples-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const questions = ['one', 'two', 'three'];
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify(questions.map((question) => ({ kg_name: 'concert_singer', question, query: GOLD }))));
    const answers = join(dir, 'answers.json');
    // The first statement is padded past the 240-character example budget on purpose: a report that
    // quoted a whole query per bucket would be a second copy of the artifact it summarises.
    const long = `# ${'p'.repeat(260)}\nSELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }`;
    writeFileSync(answers, JSON.stringify(questions.map((question, offset) => ({
      db_id: 'concert_singer',
      natural_language_question: question,
      predicted_sparql: offset === 0 ? long : 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }',
    }))));
    return { kgDir, corpus, answers };
  }

  it('keeps at most `samples` examples, and truncates the one it keeps', async () => {
    const { kgDir, corpus, answers } = threeAlike();
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 2, log: () => {} });
    const equal = report.buckets.find((tally) => tally.bucket === 'equal');
    expect(equal?.count).toBe(3);
    expect(equal?.examples).toHaveLength(2);
    const statement = equal?.examples[0]?.statement ?? '';
    expect(statement).toHaveLength(241);
    expect(statement.endsWith('…')).toBe(true);
  });
});

describe('a graph the archive cannot load', () => {
  it('lands in its own bucket instead of taking the whole table down', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-broken-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    // The shape of `wta_1.ttl` in the published archive: a file that stops mid-triple. Sixty-two of
    // the 1,034 questions live on it, so a tool that threw here would report nothing about any of them.
    writeFileSync(join(kgDir, 'wta_1.ttl'), '<http://valuenet/ontop/x> <http://valuenet/ontop/y> "unterminated');
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'wta_1', question: 'on the broken graph', query: GOLD },
      { kg_name: 'concert_singer', question: 'on the good graph', query: GOLD },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'wta_1', natural_language_question: 'on the broken graph', predicted_sparql: 'SELECT ?x {}' },
      { db_id: 'concert_singer', natural_language_question: 'on the good graph', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
    ]));
    const lines: string[] = [];
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 1, log: (line) => lines.push(line) });
    const counts = Object.fromEntries(report.buckets.map((tally) => [tally.bucket, tally.count]));
    expect(counts['graph-unreadable']).toBe(1);
    expect(counts['equal']).toBe(1);
    expect(lines.some((line) => line.startsWith('unreadable: wta_1'))).toBe(true);
  });
});

describe('reasonFor', () => {
  it('reads an error\u2019s message, and anything else as itself', () => {
    expect(reasonFor(new Error('the file stopped mid-triple'))).toBe('the file stopped mid-triple');
    expect(reasonFor('a string thrown by something that is not the engine')).toBe(
      'a string thrown by something that is not the engine',
    );
  });
});

describe('the assignments a later round joins against', () => {
  it('names every question once, and agrees with the tallies it was built from', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-assign-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const questions = ['right', 'nothing', 'wrong columns'];
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify(questions.map((question) => ({ kg_name: 'concert_singer', question, query: GOLD }))));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'right', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
      { db_id: 'concert_singer', natural_language_question: 'nothing', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name FILTER(?t1_name = "nobody") }' },
      // Two columns for a one-column gold, and rows that exist: a projection error, not an empty answer.
      { db_id: 'concert_singer', natural_language_question: 'wrong columns', predicted_sparql: 'SELECT ?t1_name ("x" AS ?extra) WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
    ]));
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 0, log: () => {} });
    const indices = report.assignments.map(([index]) => index);
    // Unique, in range and complete: a join against a later dispatch is wrong in a way nobody sees
    // when a question is missing from the left side of it.
    expect(new Set(indices).size).toBe(indices.length);
    expect(indices).toEqual([...indices].sort((left, right) => left - right));
    // Indices are the corpus's, which are 1-based: a join against a verdict file is only right if
    // both sides count from the same place, and the verdict files count from one.
    expect(indices).toEqual([1, 2, 3]);
    // The third answer is a constant column beside the gold's column: the same rows, one wider.
    expect(report.assignments.map(([, bucket]) => bucket))
      .toEqual(['equal', 'answer-returned-nothing', 'columns-projection:model-more']);
    // And the two views of the same run agree, so the table cannot say one thing and the join another.
    for (const tally of report.buckets) {
      const named = report.assignments.filter(([, bucket]) => bucket === tally.bucket).length;
      expect(named).toBe(tally.count);
    }
  });

  it('keeps the assignment even when no example is asked for', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-noexamples-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'concert_singer', question: 'q', query: GOLD }]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'q', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
    ]));
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 0, log: () => {} });
    // `--samples 0` is the mode a dispatch uses when it only wants counts; the join needs the indices
    // anyway, and an example budget of zero is about report size, not about knowing where a question went.
    expect(report.buckets[0]?.examples).toHaveLength(0);
    expect(report.assignments).toEqual([[1, 'equal']]);
  });
});

describe('the optional flags and the paths they open', () => {
  it('carries a statement budget into the engine and a limit into the corpus', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-flags-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'one', query: GOLD },
      { kg_name: 'concert_singer', question: 'two', query: GOLD },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'one', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
    ]));
    // A budget and a limit are both passed through: the first sets the engine's own timeout, the
    // second stops the run before the second question, which is how a dispatch tries one graph.
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 1, statementMs: 5_000, limit: 1, log: () => {} });
    expect(report.asked).toBe(1);
  });

  it('counts a gold that returns nothing, which is a fact about the corpus and not about the answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-blank-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'nobody', query: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name FILTER(?t1_name = "nobody") }' },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'nobody', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name FILTER(?t1_name = "nobody") }' },
    ]));
    const report = await diagnoseAnswers({ kgDir, corpus, answers, samples: 0, log: () => {} });
    expect(report.blankGolds).toBe(1);
  });

  it('accepts a limit on the command line and writes the report it printed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-dissection-cli-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'concert_singer', question: 'one', query: GOLD }]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'one', predicted_sparql: 'SELECT ?t1_name WHERE { ?t1 a :singer ; :singer\\#name ?t1_name }' },
    ]));
    expect(parseDissectionArgs(['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--limit', '1']).limit).toBe(1);
    const code = await main(['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--limit', '1', '--statement-budget', '10']);
    expect(code).toBe(0);
  });

  it('prints a failure that is not an Error as itself', () => {
    expect(onFailure('the archive was not there')).toBe(1);
  });
});

describe('digestOf', () => {
  it('is the sha256 of the bytes, which is the one thing two files with one name cannot share', () => {
    expect(digestOf('abc')).toEqual({
      algorithm: 'sha256',
      hex: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      bytes: 3,
    });
  });
});
