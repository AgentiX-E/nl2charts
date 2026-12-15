/**
 * The join-retention inventory: what a zero-call rewrite keeps, and the bar that closes the axis.
 *
 * The tests pin the three places this table could lie: the text edits (`addDistinct` / `dropDistinct`
 * / `insertPatterns`) must touch only what they name; the oracle ceiling must read the gold's join
 * triple and nothing else; and the decision must count losses on the already-equal answers, because
 * a rewrite that wins eleven and breaks one is not a rule anyone may ship.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RETENTION_RULES,
  TARGET_BUCKETS,
  addDistinct,
  describeRetention,
  dropDistinct,
  formatTerm,
  formatTriple,
  insertPatterns,
  main,
  missingJoinTriples,
  runRetention,
} from '../eval/text2sparql/retention.js';
import { digestOf } from '../eval/text2sparql/failures.js';
import type { RetentionReport } from '../eval/text2sparql/retention.js';

const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" ;
    <http://valuenet/ontop/singer#pet> <http://valuenet/ontop/pet/1> .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" .
<http://valuenet/ontop/singer/singer_id=3> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" .
`;

const NAMES = 'select ?name where { ?s a :singer . ?s :singer\\#name ?name . }';
const NAMES_DISTINCT = 'select distinct ?name where { ?s a :singer . ?s :singer\\#name ?name . }';
const BOB = 'select ?name where { ?s a :singer ; :singer\\#name ?name . FILTER(?name = "Bob") }';
const WITH_PET = 'select ?name where { ?s a :singer ; :singer\\#name ?name ; :singer\\#pet ?p . }';

describe('the deterministic text edits', () => {
  it('adds DISTINCT after SELECT when it is absent', () => {
    expect(addDistinct('select ?name WHERE { ?s a :singer }')).toBe('select DISTINCT ?name WHERE { ?s a :singer }');
  });

  it('leaves an answer that already has DISTINCT, and one with no SELECT, alone', () => {
    expect(addDistinct(NAMES_DISTINCT)).toBe(NAMES_DISTINCT);
    expect(addDistinct('construct { ?s ?p ?o } where { ?s ?p ?o }')).toBe('construct { ?s ?p ?o } where { ?s ?p ?o }');
  });

  it('removes DISTINCT after SELECT, and leaves an answer without one alone', () => {
    expect(dropDistinct(NAMES_DISTINCT)).toBe('select ?name where { ?s a :singer . ?s :singer\\#name ?name . }');
    expect(dropDistinct(NAMES)).toBe(NAMES);
  });
});

describe('formatting a gold triple', () => {
  it('writes variables, IRIs, prefixed names and escaped literals', () => {
    expect(formatTerm({ kind: 'var', name: 'x' })).toBe('?x');
    expect(formatTerm({ kind: 'iri', iri: 'http://ex/p' })).toBe('<http://ex/p>');
    expect(formatTerm({ kind: 'prefixed', prefix: '', local: 'singer#name' })).toBe(':singer\\#name');
    expect(formatTerm({ kind: 'prefixed', prefix: 'ont', local: 'name' })).toBe('ont:name');
    expect(formatTerm({ kind: 'literal', text: 'a"b\\c', quoted: true })).toBe('"a\\"b\\\\c"');
  });

  it('formats a whole triple in subject-predicate-object order', () => {
    expect(
      formatTriple({
        subject: { kind: 'var', name: 's' },
        predicate: { kind: 'prefixed', prefix: '', local: 'singer#pet' },
        object: { kind: 'var', name: 'p' },
        path: false,
      }),
    ).toBe('?s :singer\\#pet ?p');
  });
});

describe('the oracle join material', () => {
  it('returns nothing when the answer dropped no join predicate', () => {
    expect(missingJoinTriples(NAMES, NAMES)).toEqual([]);
    // A dropped literal-valued predicate is a grounding question, not a join.
    expect(missingJoinTriples(NAMES, `${NAMES.replace(' }', '')} ; :singer\\#name "Alice" }`)).toEqual([]);
  });

  it('returns the gold triples for the dropped join predicates', () => {
    expect(missingJoinTriples(NAMES, WITH_PET)).toEqual(['?s :singer\\#pet ?p']);
  });

  it('skips a path triple that happens to carry the same predicate', () => {
    const gold =
      'select ?name where { ?s :singer\\#name ?name . ?s :singer\\#pet ?p . ?s :singer\\#pet/:singer\\#x ?y }';
    expect(missingJoinTriples(NAMES, gold)).toEqual(['?s :singer\\#pet ?p']);
  });

  it('inserts patterns before the closing brace and fixes a missing separator', () => {
    expect(insertPatterns(NAMES, [])).toBe(NAMES);
    expect(insertPatterns('select ?x where { ?x :p ?y', ['?x :q ?z'])).toBe('select ?x where { ?x :p ?y');
    expect(insertPatterns('select ?x where { ?x :p ?y . }', ['?x :q ?z'])).toBe(
      'select ?x where { ?x :p ?y .\n  ?x :q ?z .\n}',
    );
    expect(insertPatterns('select ?x where { ?x :p ?y }', ['?x :q ?z'])).toBe(
      'select ?x where { ?x :p ?y .\n  ?x :q ?z .\n}',
    );
    expect(insertPatterns('select ?x where { ', ['?x :q ?z'])).toBe('select ?x where { ');
  });
});

describe('runRetention', () => {
  function archive(): { dir: string; kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-retention-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    writeFileSync(join(kgDir, 'broken.ttl'), 'this is not turtle at all\n');
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'equal names', query: NAMES },
      { kg_name: 'concert_singer', question: 'equal Bob', query: BOB },
      { kg_name: 'concert_singer', question: 'distinct missing', query: NAMES_DISTINCT },
      { kg_name: 'concert_singer', question: 'distinct extra', query: NAMES },
      { kg_name: 'concert_singer', question: 'join dropped', query: WITH_PET },
      { kg_name: 'concert_singer', question: 'distinct extra again', query: NAMES },
      { kg_name: 'concert_singer', question: 'no prediction', query: NAMES },
      { kg_name: 'broken', question: 'unreadable graph', query: NAMES },
      { kg_name: 'absent', question: 'missing graph', query: NAMES },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'equal names', predicted_sparql: NAMES },
      { db_id: 'concert_singer', natural_language_question: 'equal Bob', predicted_sparql: BOB },
      { db_id: 'concert_singer', natural_language_question: 'distinct missing', predicted_sparql: NAMES },
      { db_id: 'concert_singer', natural_language_question: 'distinct extra', predicted_sparql: NAMES_DISTINCT },
      { db_id: 'concert_singer', natural_language_question: 'join dropped', predicted_sparql: NAMES },
      { db_id: 'concert_singer', natural_language_question: 'distinct extra again', predicted_sparql: NAMES_DISTINCT },
      { db_id: 'broken', natural_language_question: 'unreadable graph', predicted_sparql: NAMES },
      { db_id: 'absent', natural_language_question: 'missing graph', predicted_sparql: NAMES },
    ]));
    return { dir, kgDir, corpus, answers };
  }

  it('prices both deterministic edits and the oracle join ceiling on the same replay', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runRetention({ kgDir, corpus, answers, samples: 0 });
    expect(report.asked).toBe(9);
    expect(report.scored).toBe(6);
    expect(report.target).toEqual({ 'row-count-differs': 1 });
    expect(report.baseline['no-query']).toBe(1);
    const byRule = Object.fromEntries(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule['add-distinct']).toMatchObject({ changed: 4, wins: 1, losses: 1 });
    expect(byRule['drop-distinct']).toMatchObject({ changed: 2, wins: 2, losses: 0 });
    expect(byRule['oracle-join-insert']).toMatchObject({ changed: 1, wins: 1, losses: 0 });
    expect(report.decision.bestRule).toBe('drop-distinct');
    expect(report.decision.bar).toBe(1);
    expect(report.decision.bestLosses).toBe(0);
    expect(report.decision.closes).toBe(false);
    const lines = describeRetention(report);
    expect(lines[0]).toContain('row-count-differs 1, values-differ 0');
    expect(lines.join('\n')).toContain('bar met; a paired arm may be dispatched');
  });

  it('closes an axis whose best deterministic rule falls short of the bar', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runRetention({ kgDir, corpus, answers, samples: 0, limit: 3 });
    expect(report.asked).toBe(3);
    expect(report.decision.closes).toBe(true);
    const tiny = await runRetention({ kgDir, corpus, answers, samples: 0, limit: 1 });
    expect(tiny.decision.bar).toBe(1);
    const none: RetentionReport = {
      ...tiny,
      rules: [
        { rule: 'add-distinct', kind: 'deterministic', changed: 0, wins: 11, losses: 0, winsByBaseline: {} },
        { rule: 'drop-distinct', kind: 'deterministic', changed: 0, wins: 0, losses: 0, winsByBaseline: {} },
        { rule: 'oracle-join-insert', kind: 'ceiling', changed: 0, wins: 0, losses: 0, winsByBaseline: {} },
      ],
      decision: { bar: 11, bestRule: 'add-distinct', bestWins: 11, bestLosses: 0, closes: false },
    };
    expect(describeRetention(none).at(-1)).toContain('bar met; a paired arm may be dispatched');
    const closed: RetentionReport = {
      ...tiny,
      target: {},
      rules: [
        { rule: 'add-distinct', kind: 'deterministic', changed: 0, wins: 0, losses: 0, winsByBaseline: {} },
        { rule: 'drop-distinct', kind: 'deterministic', changed: 0, wins: 0, losses: 0, winsByBaseline: {} },
        { rule: 'oracle-join-insert', kind: 'ceiling', changed: 0, wins: 0, losses: 0, winsByBaseline: {} },
      ],
      decision: { bar: 11, bestRule: 'add-distinct', bestWins: 0, bestLosses: 0, closes: true },
    };
    expect(describeRetention(closed).at(-1)).toContain('axis closes without spend');
  });

  it('refuses a digest that is not the answer file', async () => {
    const { kgDir, corpus, answers } = archive();
    await expect(runRetention({ kgDir, corpus, answers, samples: 0, expectDigest: 'b'.repeat(64) }))
      .rejects.toThrow('is not the answer file this table was made from');
    const hex = digestOf(readFileSync(answers)).hex;
    const report = await runRetention({ kgDir, corpus, answers, samples: 0, expectDigest: hex });
    expect(report.answersDigest.hex).toBe(hex);
  });

  it('writes the report when --out is given and prints the lines when it is not', async () => {
    const { dir, kgDir, corpus, answers } = archive();
    const out = join(dir, 'nested', 'retention.json');
    const lines: string[] = [];
    const base = ['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--samples', '0'];
    await expect(main([...base, '--out', out, '--statement-budget', '5'], { log: (line) => lines.push(line) }))
      .resolves.toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { asked: number; rules: { rule: string }[] };
    expect(written.asked).toBe(9);
    expect(written.rules.map((entry) => entry.rule)).toEqual(RETENTION_RULES.map((entry) => entry.rule));
    expect(lines.length).toBeGreaterThan(3);
    const silent: string[] = [];
    await expect(main([...base, '--limit', '2'], { log: (line) => silent.push(line) })).resolves.toBe(0);
    expect(silent.length).toBeGreaterThan(0);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(main([...base, '--limit', '1'])).resolves.toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(TARGET_BUCKETS).toEqual(['row-count-differs', 'values-differ']);
  });
});
