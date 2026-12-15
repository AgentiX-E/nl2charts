/**
 * The small-population inventory: the duplicate bucket and the gold-failure bucket.
 *
 * The fixture graph has five pets with repeated kinds and unique ages, so toggling SELECT DISTINCT
 * changes multiplicity while an extra join multiplies rows without changing the distinct support.
 * Tests pin the duplicate and gold-failure classes, both deterministic edits, the two ceilings,
 * both decision branches, the digest refusal and the CLI output.
 */
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DUPLICATE_CLASSES,
  GOLD_FAILURE_CLASSES,
  SMALL_BUCKETS,
  SMALL_RULES,
  classifyDuplicate,
  classifyGoldFailure,
  describeSmallGap,
  main,
  runSmallGap,
} from '../eval/text2sparql/small-gap.js';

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
const DISTINCT_BASE = `select distinct ?kind where ${PATTERN}`;
const FILTER_DOG = `select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "dog") }`;
const KIND_DUP = `select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . ?q a :pets . }`;
const AGE_GOLD = 'select ?age where { ?p a :pets . ?p :pets\\#age ?age . }';
const AGE_DUP = 'select ?age where { ?p a :pets . ?p :pets\\#age ?age . ?q a :pets . }';
const INVALID_GOLD = 'select ?kind where { ?p a :pets .';

describe('the classifications', () => {
  it('files a duplicate question by the SELECT modifier pair', () => {
    expect(classifyDuplicate(BASE, DISTINCT_BASE)).toBe('distinct-missing');
    expect(classifyDuplicate(DISTINCT_BASE, BASE)).toBe('distinct-extra');
    expect(classifyDuplicate(BASE, BASE)).toBe('neither-distinct');
    expect(classifyDuplicate(DISTINCT_BASE, DISTINCT_BASE)).toBe('both-distinct');
    expect(classifyDuplicate('ask { ?s :p ?o }', 'ask { ?s :p ?o }')).toBe('neither-distinct');
  });

  it('splits a failed gold into a budget stop and an engine refusal', () => {
    expect(classifyGoldFailure({ why: 'stopped', stopped: true })).toBe('stopped');
    expect(classifyGoldFailure({ why: 'the statement ran longer than 30000ms and was stopped' })).toBe('stopped');
    expect(classifyGoldFailure({ why: 'Parse error at line 1' })).toBe('refused');
  });
});

describe('runSmallGap', () => {
  function archive(): { dir: string; kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-small-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    writeFileSync(join(kgDir, 'broken.ttl'), 'this is not turtle at all\n');
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'pets', question: 'equal base', query: BASE },
      { kg_name: 'pets', question: 'equal dog', query: FILTER_DOG },
      { kg_name: 'pets', question: 'equal distinct', query: DISTINCT_BASE },
      { kg_name: 'pets', question: 'dup extra one', query: BASE },
      { kg_name: 'pets', question: 'dup extra two', query: BASE },
      { kg_name: 'pets', question: 'dup missing one', query: DISTINCT_BASE },
      { kg_name: 'pets', question: 'dup missing two', query: DISTINCT_BASE },
      { kg_name: 'pets', question: 'dup neither fixable', query: AGE_GOLD },
      { kg_name: 'pets', question: 'dup neither unfixable', query: BASE },
      { kg_name: 'pets', question: 'gold refused', query: INVALID_GOLD },
      { kg_name: 'pets', question: 'no prediction', query: BASE },
      { kg_name: 'pets', question: 'empty prediction', query: BASE },
      { kg_name: 'broken', question: 'unreadable graph', query: BASE },
      { kg_name: 'absent', question: 'missing graph', query: BASE },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'equal base', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'equal dog', predicted_sparql: FILTER_DOG },
      { db_id: 'pets', natural_language_question: 'equal distinct', predicted_sparql: DISTINCT_BASE },
      { db_id: 'pets', natural_language_question: 'dup extra one', predicted_sparql: DISTINCT_BASE },
      { db_id: 'pets', natural_language_question: 'dup extra two', predicted_sparql: DISTINCT_BASE },
      { db_id: 'pets', natural_language_question: 'dup missing one', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'dup missing two', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'dup neither fixable', predicted_sparql: AGE_DUP },
      { db_id: 'pets', natural_language_question: 'dup neither unfixable', predicted_sparql: KIND_DUP },
      { db_id: 'pets', natural_language_question: 'gold refused', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'empty prediction', predicted_sparql: '' },
      { db_id: 'broken', natural_language_question: 'unreadable graph', predicted_sparql: BASE },
      { db_id: 'absent', natural_language_question: 'missing graph', predicted_sparql: BASE },
    ]));
    return { dir, kgDir, corpus, answers };
  }

  it('prices both edits and both ceilings on one replay', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runSmallGap({ kgDir, corpus, answers, samples: 0 });
    expect(report.asked).toBe(14);
    expect(report.scored).toBe(10);
    expect(report.baseline['no-query']).toBe(2);
    expect(report.baseline.equal).toBe(3);
    expect(report.baseline['duplicates-differ']).toBe(6);
    expect(report.baseline['gold-would-not-run']).toBe(1);
    expect(report.target).toEqual({ 'duplicates-differ': 6, 'gold-would-not-run': 1 });
    expect(report.duplicateClasses).toEqual({
      'distinct-missing': 2,
      'distinct-extra': 2,
      'neither-distinct': 2,
      'both-distinct': 0,
    });
    expect(report.goldFailures).toEqual({ stopped: 0, refused: 1 });
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule.get('add-distinct')).toMatchObject({ kind: 'deterministic', changed: 7, wins: 3, losses: 1 });
    expect(byRule.get('add-distinct')?.winsByBaseline).toEqual({ 'duplicates-differ': 3 });
    expect(byRule.get('drop-distinct')).toMatchObject({ kind: 'deterministic', changed: 3, wins: 2, losses: 1 });
    expect(byRule.get('drop-distinct')?.winsByBaseline).toEqual({ 'duplicates-differ': 2 });
    expect(byRule.get('oracle-gold-distinct')).toMatchObject({ kind: 'ceiling', changed: 4, wins: 4, losses: 0 });
    expect(byRule.get('oracle-gold-distinct')?.winsByBaseline).toEqual({ 'duplicates-differ': 4 });
    expect(byRule.get('oracle-distinct-choice')).toMatchObject({ kind: 'ceiling', changed: 6, wins: 5, losses: 0 });
    expect(byRule.get('oracle-distinct-choice')?.winsByBaseline).toEqual({ 'duplicates-differ': 5 });
    expect(report.decision).toEqual({
      bar: 1,
      bestRule: 'add-distinct',
      bestWins: 3,
      bestLosses: 1,
      recoverable: 6,
      closes: true,
    });
  });

  it('closes silently when nothing in the target population can be moved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-small-quiet-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'pets', question: 'quiet', query: FILTER_DOG }]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'quiet', predicted_sparql: FILTER_DOG },
    ]));
    const report = await runSmallGap({ kgDir, corpus, answers, samples: 0 });
    expect(report.target).toEqual({});
    expect(report.rules.every((entry) => entry.wins === 0 && entry.losses === 0)).toBe(true);
    expect(report.decision).toEqual({
      bar: 1,
      bestRule: 'add-distinct',
      bestWins: 0,
      bestLosses: 0,
      recoverable: 0,
      closes: true,
    });
    expect(describeSmallGap(report).join('\n')).toContain('axis closes without spend');
  });

  it('opens the dispatch branch when one deterministic edit clears the bar without losses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-small-dispatch-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'pets', question: 'need distinct', query: DISTINCT_BASE }]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'need distinct', predicted_sparql: BASE },
    ]));
    const report = await runSmallGap({ kgDir, corpus, answers, samples: 0 });
    expect(report.decision).toEqual({
      bar: 1,
      bestRule: 'add-distinct',
      bestWins: 1,
      bestLosses: 0,
      recoverable: 1,
      closes: false,
    });
    expect(describeSmallGap(report).join('\n')).toContain('bar met; a paired arm may be dispatched');
  });

  it('takes the rule with more wins when the second deterministic rule leads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-small-lead-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'pets', question: 'dup extra one', query: BASE },
      { kg_name: 'pets', question: 'dup extra two', query: BASE },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'dup extra one', predicted_sparql: DISTINCT_BASE },
      { db_id: 'pets', natural_language_question: 'dup extra two', predicted_sparql: DISTINCT_BASE },
    ]));
    const report = await runSmallGap({ kgDir, corpus, answers, samples: 0 });
    expect(report.decision).toMatchObject({ bestRule: 'drop-distinct', bestWins: 2, bestLosses: 0, closes: false });
  });

  it('takes the fewer losses when the two deterministic rules win the same number', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-small-tie-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'pets', question: 'equal base', query: BASE },
      { kg_name: 'pets', question: 'dup missing', query: DISTINCT_BASE },
      { kg_name: 'pets', question: 'dup extra', query: BASE },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'equal base', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'dup missing', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'dup extra', predicted_sparql: DISTINCT_BASE },
    ]));
    const report = await runSmallGap({ kgDir, corpus, answers, samples: 0 });
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule.get('add-distinct')).toMatchObject({ wins: 1, losses: 1 });
    expect(byRule.get('drop-distinct')).toMatchObject({ wins: 1, losses: 0 });
    expect(report.decision).toMatchObject({ bestRule: 'drop-distinct', bestWins: 1, bestLosses: 0, closes: false });
  });

  it('refuses an answer file whose digest is not the expected one and accepts the right digest', async () => {
    const { kgDir, corpus, answers } = archive();
    const digest = createHash('sha256').update(readFileSync(answers)).digest('hex');
    await expect(runSmallGap({ kgDir, corpus, answers, samples: 0, expectDigest: '0'.repeat(64) }))
      .rejects.toThrow(/not the answer file/);
    const report = await runSmallGap({
      kgDir, corpus, answers, samples: 0, expectDigest: digest, limit: 1, statementMs: 5000,
    });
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
    expect(lines[0]).toContain('small-gap: 14 asked, 10 replayed');
    expect(lines[0]).toContain('duplicates-differ 6, gold-would-not-run 1');
    expect(lines[0]).toContain('recoverable 6');
    expect(lines[1]).toContain('distinct-missing 2, distinct-extra 2, neither-distinct 2, both-distinct 0');
    expect(lines[1]).toContain('gold-failures: stopped 0, refused 1');
    expect(lines.join('\n')).toContain('decision: bar 1');
    expect(lines.join('\n')).toContain('axis closes without spend');
    expect(JSON.parse(readFileSync(out, 'utf8')).scored).toBe(10);
  });

  it('describes a report whose rules moved nothing and prints the closing sentence', () => {
    const duplicateClasses = DUPLICATE_CLASSES.reduce(
      (acc, name) => ({ ...acc, [name]: 0 }),
      {} as Record<(typeof DUPLICATE_CLASSES)[number], number>,
    );
    const goldFailures = GOLD_FAILURE_CLASSES.reduce(
      (acc, name) => ({ ...acc, [name]: 0 }),
      {} as Record<(typeof GOLD_FAILURE_CLASSES)[number], number>,
    );
    const report = {
      corpus: 'c',
      answers: 'a',
      answersDigest: { algorithm: 'sha256' as const, hex: '0'.repeat(64), bytes: 1 },
      asked: 100,
      scored: 100,
      baseline: {},
      target: { 'duplicates-differ': 2, 'gold-would-not-run': 1 },
      duplicateClasses,
      goldFailures,
      rules: SMALL_RULES.map(({ rule, kind }) => ({ rule, kind, changed: 0, wins: 0, losses: 1, winsByBaseline: {} })),
      decision: { bar: 1, bestRule: 'add-distinct', bestWins: 0, bestLosses: 1, recoverable: 2, closes: true },
    };
    const lines = describeSmallGap(report);
    expect(lines).toHaveLength(SMALL_RULES.length + 3);
    expect(lines[0]).toContain('duplicates-differ 2, gold-would-not-run 1');
    expect(lines[lines.length - 1]).toContain('axis closes without spend');
    expect(SMALL_BUCKETS).toEqual(['duplicates-differ', 'gold-would-not-run']);
    expect(SMALL_RULES[0]?.rule).toBe('add-distinct');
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
