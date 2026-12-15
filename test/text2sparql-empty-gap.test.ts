/**
 * The empty-result axis inventory: what a zero-call edit keeps, and the bar that closes the axis.
 *
 * The tests pin the text edits, the four gold-reading/execution ceilings and the single-label
 * classes on a small graph whose buckets are known by construction: three equal answers (one with
 * a filter that `drop-filters` breaks, one with an upper-case literal that `lowercase-literals`
 * breaks, one with a LIMIT that `drop-limit` breaks), one target per class, and the two documents
 * the reader refuses (an unreadable graph, a missing graph, a missing answer).
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EMPTY_BUCKETS,
  EMPTY_CLASSES,
  EMPTY_RULES,
  classifyEmpty,
  describeEmptyGap,
  dropFilters,
  dropLimit,
  dropOneFilterCandidates,
  goldLimit,
  goldLiterals,
  goldPattern,
  literalSpans,
  literalValues,
  lowercaseLiterals,
  main,
  runEmptyGap,
  trailingModifiers,
} from '../eval/text2sparql/empty-gap.js';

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
`;

const BASE = 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . }';
const FILTERED = 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "cat") }';
const UPPER_GOLD = 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "Cat") }';
const LIMITED = 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . } order by ?kind limit 2';

describe('the text edits', () => {
  it('scans literals with quotes, escapes, long strings, comments and typed suffixes', () => {
    const query = [
      'PREFIX : <http://valuenet/ontop/>',
      '# "not a literal"',
      'select ?x where { ?s :p ?x . FILTER(?x = "a \\"b\\" c" || ?x = \'single\') }',
      'bind("""long text""" as ?t) bind("7"^^xsd:integer as ?n) bind("hi"@en as ?l)',
    ].join('\n');
    const spans = literalSpans(query);
    expect(spans.map((span) => span.value)).toEqual(['a \\"b\\" c', 'single', 'long text', '7', 'hi']);
    expect(spans.map((span) => span.typed)).toEqual([false, false, false, true, true]);
    expect(literalValues('select ?s where { ?s :p ?o }')).toEqual([]);
    expect(literalValues('select ?s where { ?s :p ?o } # "trailing"')).toEqual([]);
    expect(literalValues('filter(?x < 3)')).toEqual([]);
    expect(literalSpans('bind("unterminated as ?x)')[0]?.value).toBe('unterminated as ?x)');
  });

  it('folds literals to lower case and leaves IRIs and typed suffixes alone', () => {
    expect(lowercaseLiterals('select ?x where { ?x <http://EX/Path> ?y . FILTER(?y = "CÄT") }')).toBe(
      'select ?x where { ?x <http://EX/Path> ?y . FILTER(?y = "cät") }',
    );
    expect(lowercaseLiterals('select ?x where { ?x :p ?y . FILTER(?y = "cat") }')).toBe(
      'select ?x where { ?x :p ?y . FILTER(?y = "cat") }',
    );
    expect(lowercaseLiterals('select ?x where { ?x :p ?y }')).toBe('select ?x where { ?x :p ?y }');
    expect(lowercaseLiterals('bind("AB"^^xsd:string as ?x)')).toBe('bind("ab"^^xsd:string as ?x)');
  });

  it('reads, drops and copies trailing LIMIT/OFFSET modifiers', () => {
    const query = `${BASE} limit 5 offset 2`;
    expect(trailingModifiers(query)).toBe('limit 5 offset 2');
    expect(trailingModifiers(`${BASE} offset 3`)).toBe('offset 3');
    expect(trailingModifiers(`${BASE} offset 3 limit 4`)).toBe('offset 3 limit 4');
    expect(trailingModifiers(BASE)).toBeUndefined();
    expect(dropLimit(query)).toBe(BASE);
    expect(dropLimit(`${BASE} limit 5`)).toBe(BASE);
    expect(dropLimit(BASE)).toBe(BASE);
    expect(goldLimit(query, `${BASE} limit 10`)).toBe(`${BASE} limit 10`);
    expect(goldLimit(`${BASE} limit 5`, `${BASE} limit 5`)).toBeUndefined();
    expect(goldLimit(`${BASE} limit 5`, `${BASE} LIMIT 5`)).toBeUndefined();
    expect(goldLimit(`${BASE} limit 5`, BASE)).toBe(BASE);
    expect(goldLimit(BASE, `${BASE} limit 3`)).toBe(`${BASE} limit 3`);
    expect(goldLimit(BASE, BASE)).toBeUndefined();
  });

  it('removes parenthesised FILTER calls and skips the forms it cannot delimit', () => {
    const query = 'select ?x where { ?s :p ?x . FILTER( regex(?x, "a b)") && ?x != "z") FILTER NOT EXISTS { ?s :q ?y } }';
    expect(dropOneFilterCandidates(query)).toEqual([
      'select ?x where { ?s :p ?x . FILTER NOT EXISTS { ?s :q ?y } }',
    ]);
    expect(dropFilters(query)).toBe('select ?x where { ?s :p ?x . FILTER NOT EXISTS { ?s :q ?y } }');
    const two = 'select ?x where { ?s :p ?x . FILTER(?x != "a") FILTER(?x != "b") }';
    expect(dropOneFilterCandidates(two)).toHaveLength(2);
    expect(dropFilters(two)).toBe('select ?x where { ?s :p ?x . }');
    expect(dropFilters('select ?x where { ?s :p ?x . FILTER (?x != "a" }')).toBe('select ?x where { ?s :p ?x . FILTER (?x != "a" }');
    expect(dropFilters(BASE)).toBe(BASE);
  });

  it('aligns literals with the gold, exactly, by case, then by position', () => {
    expect(goldLiterals('select ?x where { ?s :p ?x . FILTER(?x = "CAT") }', FILTERED)).toBe(
      'select ?x where { ?s :p ?x . FILTER(?x = "cat") }',
    );
    expect(goldLiterals('select ?x where { ?s :p ?x . FILTER(?x = "zzz") }', FILTERED)).toBe(
      'select ?x where { ?s :p ?x . FILTER(?x = "cat") }',
    );
    expect(goldLiterals('select ?x where { ?s :p ?x . FILTER(?x = "cat") }', FILTERED)).toBeUndefined();
    expect(goldLiterals('select ?x where { ?s :p ?x . FILTER(?x = "cat") }', BASE)).toBeUndefined();
    expect(goldLiterals(BASE, FILTERED)).toBeUndefined();
    expect(goldLiterals('filter("a" || "b")', 'filter("a" || "b")')).toBeUndefined();
    expect(goldLiterals('filter("a" || "b")', 'filter("x" || "y")')).toBe('filter("x" || "y")');
    expect(goldLiterals('filter("a" || "b")', 'filter("x")')).toBeUndefined();
    expect(goldLiterals('filter("A")', 'filter("a" || "b" || "a")')).toBeUndefined();
  });

  it('swaps the graph pattern with the gold, preferring the WHERE block and refusing bad shapes', () => {
    const wrong = 'select ?kind where { ?p a :pets . ?p :pets\\#age ?age . }';
    expect(goldPattern(wrong, BASE)).toBe('select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . }');
    expect(goldPattern(BASE, BASE)).toBeUndefined();
    expect(goldPattern('construct { ?s ?p ?o } where { ?s ?p ?o }', 'construct { ?a ?b ?c } where { ?a ?b ?c }'))
      .toBe('construct { ?s ?p ?o } where { ?a ?b ?c }');
    expect(goldPattern('select ?x { ?x :p ?y }', 'select ?x { ?x :q ?z }')).toBe('select ?x { ?x :q ?z }');
    expect(goldPattern('select ?x where ?x :p ?y', BASE)).toBeUndefined();
    expect(goldPattern(BASE, 'select ?x where { ?x :p ?y')).toBeUndefined();
    expect(goldPattern('select ?x where { ?x :p ?y', BASE)).toBeUndefined();
  });

  it('assigns one class by first matching feature', () => {
    expect(classifyEmpty(BASE, BASE, 'q', true)).toBe('would-not-run');
    expect(classifyEmpty(`${BASE} limit 2`, BASE, 'q', false)).toBe('limit');
    expect(classifyEmpty('select ?x where { ?s :p ?x . OPTIONAL { ?s :q ?y } }', BASE, 'q', false)).toBe('optional');
    expect(classifyEmpty('select ?x where { ?s :p ?x . FILTER(?x = "CAT") }', 'select ?x where { ?s :p ?x . FILTER(?x = "cat") }', 'q', false)).toBe('literal-case');
    expect(classifyEmpty('select ?x where { ?s :p ?x . FILTER(?x = "cat"^^xsd:string) }', 'select ?x where { ?s :p ?x . FILTER(?x = "cat") }', 'q', false)).toBe('literal-type');
    expect(classifyEmpty('select ?x where { ?s :p ?x . FILTER(?x = "dog") }', 'select ?x where { ?s :p ?x . FILTER(?x = "cat") }', 'q', false)).toBe('literal-missing');
    expect(classifyEmpty('select ?kind where { ?p a :pets . }', BASE, 'q', false)).toBe('missing-predicate');
    expect(classifyEmpty('select ?kind where { ?p a :pets . ?p :pets\\#age ?age . FILTER(?age > 100) }', BASE, 'q', false)).toBe('other-structure');
    expect(classifyEmpty('select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind != ?kind) }', BASE, 'q', false)).toBe('other-structure');
  });
});

describe('runEmptyGap', () => {
  function archive(): { dir: string; kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-empty-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    writeFileSync(join(kgDir, 'broken.ttl'), 'this is not turtle at all\n');
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'pets', question: 'equal base', query: BASE },
      { kg_name: 'pets', question: 'equal filtered', query: FILTERED },
      { kg_name: 'pets', question: 'equal upper', query: UPPER_GOLD },
      { kg_name: 'pets', question: 'equal limited', query: LIMITED },
      { kg_name: 'pets', question: 'limit target', query: BASE },
      { kg_name: 'pets', question: 'optional target', query: BASE },
      { kg_name: 'pets', question: 'case target', query: FILTERED },
      { kg_name: 'pets', question: 'filter target', query: BASE },
      { kg_name: 'pets', question: 'broken target', query: BASE },
      { kg_name: 'pets', question: 'structure target', query: BASE },
      { kg_name: 'pets', question: 'pattern target', query: BASE },
      { kg_name: 'pets', question: 'literal target', query: FILTERED },
      { kg_name: 'pets', question: 'no prediction', query: BASE },
      { kg_name: 'broken', question: 'unreadable graph', query: BASE },
      { kg_name: 'absent', question: 'missing graph', query: BASE },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'equal base', predicted_sparql: BASE },
      { db_id: 'pets', natural_language_question: 'equal filtered', predicted_sparql: FILTERED },
      { db_id: 'pets', natural_language_question: 'equal upper', predicted_sparql: UPPER_GOLD },
      { db_id: 'pets', natural_language_question: 'equal limited', predicted_sparql: LIMITED },
      { db_id: 'pets', natural_language_question: 'limit target', predicted_sparql: `${BASE} limit 2 offset 5` },
      { db_id: 'pets', natural_language_question: 'optional target', predicted_sparql: 'select ?kind where { ?p a :pets . OPTIONAL { ?p :pets\\#kind ?kind . } FILTER(?kind = "zzz") }' },
      { db_id: 'pets', natural_language_question: 'case target', predicted_sparql: 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "CAT") }' },
      { db_id: 'pets', natural_language_question: 'filter target', predicted_sparql: 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "bird") }' },
      { db_id: 'pets', natural_language_question: 'broken target', predicted_sparql: 'select ?kind where { ?p a :pets .' },
      { db_id: 'pets', natural_language_question: 'structure target', predicted_sparql: 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind != ?kind) }' },
      { db_id: 'pets', natural_language_question: 'pattern target', predicted_sparql: 'select ?kind where { ?p a :pets . ?p :pets\\#age ?age . FILTER(?age > 100) }' },
      { db_id: 'pets', natural_language_question: 'literal target', predicted_sparql: 'select ?kind where { ?p a :pets . ?p :pets\\#kind ?kind . FILTER(?kind = "zzz") }' },
      { db_id: 'broken', natural_language_question: 'unreadable graph', predicted_sparql: BASE },
      { db_id: 'absent', natural_language_question: 'missing graph', predicted_sparql: BASE },
    ]));
    return { dir, kgDir, corpus, answers };
  }

  it('prices the deterministic edits, the classes and the gold-reading ceilings on one replay', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runEmptyGap({ kgDir, corpus, answers, samples: 0 });
    expect(report.asked).toBe(15);
    expect(report.scored).toBe(12);
    expect(report.baseline['no-query']).toBe(1);
    expect(report.baseline.equal).toBe(4);
    expect(report.target).toEqual({ 'answer-returned-nothing': 7, 'answer-would-not-run:other': 1 });
    expect(report.classes).toEqual({
      limit: 1,
      optional: 1,
      'literal-case': 1,
      'literal-type': 0,
      'literal-missing': 2,
      'missing-predicate': 0,
      'other-structure': 2,
      'would-not-run': 1,
    });
    expect(report.classesByBucket['answer-returned-nothing']).toEqual({
      limit: 1,
      optional: 1,
      'literal-case': 1,
      'literal-type': 0,
      'literal-missing': 2,
      'missing-predicate': 0,
      'other-structure': 2,
      'would-not-run': 0,
    });
    expect(report.classesByBucket['answer-would-not-run:other']?.['would-not-run']).toBe(1);
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule.get('drop-limit')).toMatchObject({ kind: 'deterministic', changed: 2, wins: 1, losses: 1 });
    expect(byRule.get('drop-limit')?.winsByBaseline).toEqual({ 'answer-returned-nothing': 1 });
    expect(byRule.get('drop-filters')).toMatchObject({ changed: 8, wins: 3, losses: 2 });
    expect(byRule.get('lowercase-literals')).toMatchObject({ changed: 2, wins: 1, losses: 1 });
    expect(byRule.get('oracle-gold-limit')).toMatchObject({ changed: 1, wins: 1, losses: 0 });
    expect(byRule.get('oracle-gold-literals')).toMatchObject({ changed: 2, wins: 2, losses: 0 });
    expect(byRule.get('oracle-drop-filter')).toMatchObject({ changed: 6, wins: 3, losses: 0 });
    expect(byRule.get('oracle-gold-pattern')).toMatchObject({ changed: 6, wins: 6, losses: 0 });
    expect(report.decision).toEqual({
      bar: 1,
      bestRule: 'drop-filters',
      bestWins: 3,
      bestLosses: 2,
      closes: true,
    });
  });

  it('closes an axis whose best deterministic rule has fewer wins than the bar', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runEmptyGap({ kgDir, corpus, answers, samples: 0, limit: 2, statementMs: 5000 });
    expect(report.asked).toBe(2);
    expect(report.decision.bar).toBe(1);
    expect(report.decision.bestWins).toBe(0);
    expect(report.decision.closes).toBe(true);
  });

  it('refuses an answer file whose digest is not the expected one and accepts the right digest', async () => {
    const { kgDir, corpus, answers } = archive();
    const digest = (await import('node:crypto')).createHash('sha256').update(readFileSync(answers)).digest('hex');
    await expect(runEmptyGap({ kgDir, corpus, answers, samples: 0, expectDigest: '0'.repeat(64) })).rejects.toThrow(/not the answer file/);
    const report = await runEmptyGap({ kgDir, corpus, answers, samples: 0, expectDigest: digest, limit: 1 });
    expect(report.asked).toBe(1);
  });

  it('prints the report and writes the JSON when --out is given', async () => {
    const { dir, kgDir, corpus, answers } = archive();
    const out = join(dir, 'out.json');
    const lines: string[] = [];
    const code = await main([
      '--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--samples', '0', '--out', out,
    ], { log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines[0]).toContain('empty-gap: 15 asked, 12 replayed');
    expect(lines[0]).toContain('answer-returned-nothing 7, answer-would-not-run:other 1');
    expect(lines[0]).toContain('classes: limit 1, optional 1');
    expect(lines.join('\n')).toContain('decision: bar 1');
    expect(JSON.parse(readFileSync(out, 'utf8')).scored).toBe(12);
  });

  it('describes a report whose rules won nothing and a clean log path', () => {
    const report = {
      corpus: 'c', answers: 'a',
      answersDigest: { algorithm: 'sha256' as const, hex: '0'.repeat(64), bytes: 1 },
      asked: 100, scored: 100,
      baseline: {}, target: { 'answer-returned-nothing': 3, 'answer-would-not-run:other': 2 },
      classes: EMPTY_CLASSES.reduce((acc, name) => ({ ...acc, [name]: 0 }), {} as Record<(typeof EMPTY_CLASSES)[number], number>),
      classesByBucket: {
        'answer-returned-nothing': EMPTY_CLASSES.reduce((acc, name) => ({ ...acc, [name]: 0 }), {} as Record<(typeof EMPTY_CLASSES)[number], number>),
        'answer-would-not-run:other': EMPTY_CLASSES.reduce((acc, name) => ({ ...acc, [name]: 0 }), {} as Record<(typeof EMPTY_CLASSES)[number], number>),
      },
      rules: EMPTY_RULES.map(({ rule, kind }) => ({ rule, kind, changed: 0, wins: 0, losses: 1, winsByBaseline: {} })),
      decision: { bar: 1, bestRule: 'drop-limit', bestWins: 0, bestLosses: 1, closes: true },
    };
    const lines = describeEmptyGap(report);
    expect(lines).toHaveLength(EMPTY_RULES.length + 2);
    expect(lines[0]).toContain('limit 0, optional 0');
    expect(lines[EMPTY_RULES.length + 1]).toContain('axis closes without spend');
    expect(EMPTY_BUCKETS).toEqual(['answer-returned-nothing', 'answer-would-not-run:other']);
    expect(EMPTY_CLASSES[0]).toBe('limit');
  });

  it('prints the dispatch sentence when a deterministic rule meets the bar without losses', () => {
    const report = {
      corpus: 'c', answers: 'a',
      answersDigest: { algorithm: 'sha256' as const, hex: '0'.repeat(64), bytes: 1 },
      asked: 100, scored: 100,
      baseline: {}, target: {},
      classes: {} as Record<(typeof EMPTY_CLASSES)[number], number>,
      classesByBucket: {},
      rules: [],
      decision: { bar: 1, bestRule: 'drop-limit', bestWins: 1, bestLosses: 0, closes: false },
    };
    expect(describeEmptyGap(report).join('\n')).toContain('bar met; a paired arm may be dispatched');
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
