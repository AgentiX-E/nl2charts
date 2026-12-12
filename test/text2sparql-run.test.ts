/**
 * The board runner: what it counts, and the three ways a harness can lie about what it counted.
 *
 * A missing graph is not a wrong answer, a gold query that will not parse is not a wrong answer,
 * and a prediction that will not parse *is* a wrong answer — three different sentences that a
 * single "accuracy" would flatten. So each is asserted by name, over a fixture small enough that
 * the expected numbers can be counted on the page rather than trusted from the run.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CORPUS, main, parseArgs, runStatement, scoreOne, toConsole } from '../eval/text2sparql/run.js';
import { readVerdicts } from '../eval/text2sparql/paired.js';
import { StatementStopped } from '../eval/text2sparql/isolate.js';
import { CHEAP_COUNT, CORRELATED_NOT_EXISTS, denseGraph } from './helpers/sparql-pathological.js';

const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" .
`;

const NAMES = 'select ?t1_name where { ?t1 a :singer . ?t1 :singer\\#name ?t1_name . }';
const COUNT = 'select (count( *) as ?n) where { ?t1 a :singer . }';

function fixture(): { corpus: string; reference: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sparql-run-'));
  writeFileSync(join(dir, 'corpus.json'), JSON.stringify([
    { kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES },
    { kg_name: 'concert_singer', question: 'How many singers?', query: COUNT },
    { kg_name: 'concert_singer', question: 'A question with no answer.', query: 'select ?t1 where { ?t1 a :nothing . }' },
    { kg_name: 'nowhere', question: 'Anything at all?', query: 'select ?s where { ?s ?p ?o }' },
  ]));
  writeFileSync(join(dir, 'predictions.json'), JSON.stringify([
    {
      db_id: 'concert_singer',
      natural_language_question: 'Names of all singers.',
      predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?name WHERE { ?s a :singer ; :singer\\#name ?name }',
    },
    {
      db_id: 'concert_singer',
      natural_language_question: 'How many singers?',
      // Right row count, wrong question: the names instead of the count.
      predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?n WHERE { ?s :singer\\#name ?n }',
    },
    {
      db_id: 'concert_singer',
      natural_language_question: 'A question with no answer.',
      predicted_sparql: 'SELECT WHERE {',
    },
    {
      db_id: 'nowhere',
      natural_language_question: 'Anything at all?',
      predicted_sparql: 'SELECT * WHERE { ?s ?p ?o }',
    },
  ]));
  return { corpus: join(dir, 'corpus.json'), reference: join(dir, 'predictions.json'), out: join(dir, 'reading.json') };
}

function kgDirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparql-kg-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

describe('parseArgs', () => {
  it('needs a directory of graphs, because there is no default board', () => {
    expect(parseArgs([])).toBe('--kg-dir is required: the board is read over a directory of graphs');
  });

  it('names an argument it does not understand', () => {
    expect(parseArgs(['stray'])).toBe('unexpected argument stray');
    expect(parseArgs(['--nope', 'x'])).toBe('unknown flag --nope');
  });

  it('refuses a flag with no value', () => {
    expect(parseArgs(['--kg-dir'])).toBe('--kg-dir needs a value');
    expect(parseArgs(['--kg-dir', '--limit', '3'])).toBe('--kg-dir needs a value');
  });

  it('refuses a limit that is not a positive integer', () => {
    expect(parseArgs(['--kg-dir', 'x', '--limit', '0'])).toBe('--limit must be a positive integer, not 0');
    expect(parseArgs(['--kg-dir', 'x', '--limit', '2.5'])).toBe('--limit must be a positive integer, not 2.5');
  });

  it('takes a statement budget in seconds, and refuses one that is not a duration', () => {
    expect(parseArgs(['--kg-dir', 'x', '--statement-budget', '30'])).toMatchObject({ statementMs: 30_000 });
    // Zero is a real instruction rather than a typo: it stops every statement, which is how the
    // budget is exercised without waiting for a statement that overruns it.
    expect(parseArgs(['--kg-dir', 'x', '--statement-budget', '0'])).toMatchObject({ statementMs: 0 });
    expect(parseArgs(['--kg-dir', 'x', '--statement-budget', 'half'])).toBe(
      '--statement-budget must be a number of seconds, not half',
    );
    expect(parseArgs(['--kg-dir', 'x', '--statement-budget', '-1'])).toBe(
      '--statement-budget must be a number of seconds, not -1',
    );
  });

  it('falls back to the path the workflow leaves the corpus at', () => {
    const parsed = parseArgs(['--kg-dir', 'kg']);
    expect(typeof parsed).not.toBe('string');
    expect(typeof parsed === 'string' ? '' : parsed.corpus).toBe(DEFAULT_CORPUS);
  });

  it('takes a label for the row it scores, because an arm is not the published system', () => {
    // The same file shape scores either a published system's answers or this repository's, and a
    // reading that called our own arm `gpt-3.5 zero-shot` would credit a score to a system that never
    // ran. The label is the only thing that distinguishes the two rows in a log.
    expect(parseArgs(['--kg-dir', 'x'])).not.toHaveProperty('label');
    expect(parseArgs(['--kg-dir', 'x', '--label', 'this repository (one call per question)'])).toMatchObject({
      label: 'this repository (one call per question)',
    });
  });

  it('takes a verdict file to write, and refuses the flag without a path', () => {
    // A reading is four counters; a *pair* of readings is a table of four cells, and that table
    // cannot be built from counters. The verdict file is what makes round 334's 460/18/23/465
    // recomputable by somebody who was not there when it was measured.
    expect(parseArgs(['--kg-dir', 'x'])).not.toHaveProperty('verdicts');
    expect(parseArgs(['--kg-dir', 'x', '--verdicts', 'v.json'])).toMatchObject({ verdicts: 'v.json' });
    expect(parseArgs(['--kg-dir', 'x', '--verdicts'])).toBe('--verdicts needs a value');
  });

  it('takes the flags it documents', () => {
    expect(parseArgs(['--kg-dir', 'kg', '--corpus', 'c.json', '--limit', '10', '--out', 'o.json'])).toEqual({
      kgDir: 'kg',
      corpus: 'c.json',
      limit: 10,
      out: 'o.json',
    });
  });
});

describe('toConsole', () => {
  it('prints the line it is given, so a terminal run and a test read the same reading', () => {
    // The entry path is a line only the process running the tool reaches; a call a test can make is
    // the difference between "this is what the tool prints" and "this is what the tool printed once".
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    toConsole('gold replay: 1 returned rows, 0 returned nothing, 0 failed to run');
    expect(spy).toHaveBeenCalledWith('gold replay: 1 returned rows, 0 returned nothing, 0 failed to run');
    spy.mockRestore();
  });
});

describe('runStatement', () => {
  it('keeps a failure as a value, with the reason on one line', async () => {
    const engine = {
      run: async (): Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> => {
        throw new Error('Parse error at line 1\nsecond line');
      },
    };
    expect(await runStatement(engine, 'SELECT')).toEqual({ ok: false, why: 'Parse error at line 1' });
  });

  it('renders a throw that is not an Error, because a driver can throw a string', async () => {
    const engine = {
      run: async (): Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case being tested
        throw 'boom';
      },
    };
    expect(await runStatement(engine, 'SELECT')).toEqual({ ok: false, why: 'boom' });
  });
});

describe('a graph whose vocabulary is not the corpus\'s', () => {
  it('counts the pairs that name a predicate the graph does not hold, and says which', async () => {
    // `flight_2` in the published archive is this shape: the corpus writes `:airlines\#ref-uid` and
    // the graph holds `flights\#join-airline`. The pattern cannot match, so the question is
    // unanswerable before any model is called — and the count is what makes that visible.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-thin-'));
    const corpus = join(dir, 'corpus.json');
    const out = join(dir, 'reading.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'thin', question: 'How old is Alice?', query: 'select ?age where { ?s :singer\\#age ?age . }' },
      { kg_name: 'thin', question: 'What is Alice called?', query: 'select ?name where { ?s :singer\\#name ?name . }' },
    ]));
    const lines: string[] = [];
    const code = await main(
      [
        '--kg-dir', kgDirWith({
          'spider_thin.ttl': '<http://x> a <http://valuenet/ontop/singer> ; <http://valuenet/ontop/singer#name> "Alice" .',
        }),
        '--corpus', corpus, '--out', out,
      ],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain(
      'conformance: 1 pairs name a predicate their graph does not hold, 1 of them with a blank gold — singer#age (1)',
    );
    const reading = JSON.parse(readFileSync(out, 'utf8')) as {
      conformance: { pairsUsingAbsent: number; blankGoldsUsingAbsent: number; examples: string[] };
    };
    expect(reading.conformance).toEqual({
      pairsUsingAbsent: 1,
      blankGoldsUsingAbsent: 1,
      examples: ['singer#age (1)'],
      unjudged: 0,
    });
  });

  it('counts the pairs on a graph that will not load, because the reading needs the text, not the engine', async () => {
    // The archive's `wta_1` is truncated mid-triple, so no statement over it can run. Its
    // vocabulary is still on disk, and "this query names a predicate the file never writes" is a
    // fact about that text. Leaving those pairs out would make a sentence about the whole corpus
    // quietly a sentence about the subset that happened to parse — the same failure as reading a
    // board over nineteen graphs and saying twenty.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-broken-vocabulary-'));
    const corpus = join(dir, 'corpus.json');
    const out = join(dir, 'reading.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'truncated', question: 'How old is Alice?', query: 'select ?age where { ?s :singer\\#age ?age . }' },
    ]));
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDirWith({ 'spider_truncated.ttl': '<http://a> <http://b> "unterminated .\n' }), '--corpus', corpus, '--out', out],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('unreadable: truncated — ');
    expect(text).toContain(
      'conformance: 1 pairs name a predicate their graph does not hold, 0 of them with a blank gold — singer#age (1)',
    );
    const reading = JSON.parse(readFileSync(out, 'utf8')) as {
      conformance: { pairsUsingAbsent: number; blankGoldsUsingAbsent: number; examples: string[]; unjudged: number };
    };
    expect(reading.conformance).toEqual({
      pairsUsingAbsent: 1,
      blankGoldsUsingAbsent: 0,
      examples: ['singer#age (1)'],
      unjudged: 0,
    });
  });

  it('counts a pair whose gold would not run, because the vocabulary is read before the engine is asked', async () => {
    // The statement is refused with a parse error, which is a fact about the corpus. The predicate
    // it names is still absent from the graph, which is a fact about the pair of archives — and the
    // second one does not become untrue because the first one happened.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-broken-gold-vocabulary-'));
    const corpus = join(dir, 'corpus.json');
    const out = join(dir, 'reading.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'How old is Alice?', query: 'select ?age where { ?s :singer\\#age ?age . } }' },
    ]));
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--out', out],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('gold replay: 0 returned rows, 0 returned nothing, 1 failed to run');
    expect(text).toContain(
      'conformance: 1 pairs name a predicate their graph does not hold, 0 of them with a blank gold — singer#age (1)',
    );
  });

  it('counts a pair whose gold was stopped by the budget, which is the corpus\'s own case', async () => {
    // `world_1` pair 764 is stopped at thirty seconds. Its gold names no absent predicate, but the
    // tally must not depend on that: a stopped statement is unread, not exempt from arithmetic.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-stopped-vocabulary-'));
    const corpus = join(dir, 'corpus.json');
    const out = join(dir, 'reading.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'How old is Alice?', query: 'select ?age where { ?s :singer\\#age ?age . }' },
    ]));
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--out', out, '--statement-budget', '0'],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('budget: 1 statements ran longer than 0ms and were stopped');
    expect(text).toContain(
      'conformance: 1 pairs name a predicate their graph does not hold, 0 of them with a blank gold — singer#age (1)',
    );
  });

  it('says how many pairs it could not judge, rather than counting them as conforming', async () => {
    // A graph that is not on disk has no vocabulary to compare against, so the pair is neither
    // conforming nor absent: it is unjudged, and the count says so. Zero would be a claim.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-unjudged-'));
    const corpus = join(dir, 'corpus.json');
    const out = join(dir, 'reading.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'nowhere', question: 'How old is Alice?', query: 'select ?age where { ?s :singer\\#age ?age . }' },
    ]));
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDirWith({ 'spider_other.ttl': TTL }), '--corpus', corpus, '--out', out],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('conformance: 1 pairs not judged — the graph text is not on disk');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as { conformance: { pairsUsingAbsent: number; unjudged: number } };
    expect(reading.conformance).toMatchObject({ pairsUsingAbsent: 0, unjudged: 1 });
  });
});

describe('an empty graph', () => {
  it('is named in the reading, and a blank answer over it is counted as blank rather than as skill', async () => {
    // A zero-byte graph answers every question with nothing. Two blank answers are equal, so the
    // pair is scored correct — and on this corpus that is how a fifth of the reference row is made.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-empty-'));
    const corpus = join(dir, 'corpus.json');
    const reference = join(dir, 'predictions.json');
    const out = join(dir, 'reading.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'hollow', question: 'Any singers at all?', query: 'select ?t1_name where { ?t1 a :singer . ?t1 :singer\\#name ?t1_name . }' },
    ]));
    writeFileSync(reference, JSON.stringify([
      {
        db_id: 'hollow',
        natural_language_question: 'Any singers at all?',
        predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?name WHERE { ?s :singer\\#name ?name }',
      },
    ]));
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDirWith({ 'spider_hollow.ttl': '' }), '--corpus', corpus, '--reference', reference, '--out', out],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('1 graphs on disk (1 empty), 0 missing');
    expect(text).toContain('empty: hollow — the file on disk holds no triples');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as {
      graphsEmpty: string[];
      replay: { rows: number; empty: number };
      reference: {
        correct: number;
        correctOverEmpty: number;
        blankGolds: number;
        judgeable: { correct: number; scored: number; accuracyPercent: number };
        accuracy: number;
      };
    };
    expect(reading.graphsEmpty).toEqual(['hollow']);
    expect(reading.replay).toMatchObject({ rows: 0, empty: 1 });
    expect(reading.reference).toMatchObject({ correct: 1, correctOverEmpty: 1, blankGolds: 1 });
    // The one question on this board has a blank gold, so with it taken out there is nothing left to
    // judge. The zero is not a failure and it is printed as a zero with its denominator, which is what
    // keeps "no question could be judged" apart from "every question was judged and all were wrong".
    expect(reading.reference.judgeable).toEqual({ correct: 0, scored: 0, accuracyPercent: 0 });
    expect(text).toContain('judgeable: 0 of 0 = 0.00% — excluding 1 with a blank gold (1 of those were correct by returning nothing)');
  });
});

describe('the statement budget', () => {
  it('marks a stopped statement as stopped rather than as a parse failure', async () => {
    const engine = {
      run: async (): Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> => {
        throw new StatementStopped(30_000);
      },
    };
    expect(await runStatement(engine, 'SELECT')).toEqual({
      ok: false,
      why: 'the statement ran longer than 30000ms and was stopped',
      stopped: true,
    });
  });

  it('counts a prediction this harness stopped as unread, and one that failed as wrong', async () => {
    const gold = { ok: true as const, columns: ['n'], rows: [{ n: '1' }] };
    const stopped = await scoreOne(
      {
        run: async (): Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> => {
          throw new StatementStopped(1_000);
        },
      },
      gold,
      'SELECT',
    );
    // Nothing was learned about a query that was never allowed to finish, so it cannot be a model
    // failure; a query that ran and threw is the model's, so it stays wrong.
    expect(stopped).toEqual({
      verdict: { kind: 'unread', why: 'the statement ran longer than 1000ms and was stopped' },
      stopped: true,
    });
    const failed = await scoreOne(
      {
        run: async (): Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> => {
          throw new Error('SPARQL execution failed: nope');
        },
      },
      gold,
      'SELECT',
    );
    expect(failed).toEqual({ verdict: { kind: 'wrong', why: 'SPARQL execution failed: nope' }, stopped: false });
  });

  it('runs a published answer under the prefix convention the corpus is written in', async () => {
    // The gold queries need the default prefix declared and none of them declares it; the harness has
    // always added it there. The published answers are queries in the same convention — 27 of the
    // 1,034 write `:singer\#name` and no prefix — and an engine handed one answers "unbound prefix".
    // An instrument that normalises one side and not the other measures the difference between two
    // conventions rather than the system's answers, so the same function runs on both.
    const seen: string[] = [];
    const engine = {
      run: async (statement: string): Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }> => {
        seen.push(statement);
        if (!/(^|\s)prefix\s*:/i.test(statement)) throw new Error('SPARQL execution failed: unbound prefix :');
        return { columns: ['n'], rows: [{ n: '1' }] };
      },
    };
    const gold = { ok: true as const, columns: ['n'], rows: [{ n: '1' }] };
    const bare = await scoreOne(engine, gold, 'SELECT (COUNT(*) AS ?n) WHERE { ?s :singer\\#age ?a }');
    expect(bare).toEqual({ verdict: { kind: 'correct' }, stopped: false });
    expect(seen[0]!.startsWith('PREFIX : <http://valuenet/ontop/>')).toBe(true);
    // And a query that brought its own declaration is not given a second one: two prefixes on one
    // query is a different text from the answer the system wrote.
    const declared = await scoreOne(engine, gold, 'PREFIX : <http://valuenet/ontop/>\nSELECT (COUNT(*) AS ?n) WHERE { ?s :singer\\#age ?a }');
    expect(declared).toEqual({ verdict: { kind: 'correct' }, stopped: false });
    expect(seen[1]!.match(/prefix\s*:/gi)).toHaveLength(1);
  });

  it('stops a published answer that would not return in time, and says how many it stopped', async () => {
    // The gold is cheap and the prediction is the corpus's own quadratic answer, so the two buckets
    // are decided by cost alone: the pair is read, and the answer is unread rather than wrong.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-budget-'));
    const corpus = join(dir, 'corpus.json');
    const reference = join(dir, 'predictions.json');
    const out = join(dir, 'reading.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'dense', question: 'Countries without English.', query: CHEAP_COUNT }]));
    writeFileSync(reference, JSON.stringify([
      { db_id: 'dense', natural_language_question: 'Countries without English.', predicted_sparql: CORRELATED_NOT_EXISTS },
    ]));
    const lines: string[] = [];
    const code = await main(
      [
        '--kg-dir', kgDirWith({ 'spider_dense.ttl': denseGraph(20) }),
        '--corpus', corpus,
        '--reference', reference,
        '--out', out,
        '--statement-budget', '0.2',
      ],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('gold replay: 1 returned rows, 0 returned nothing, 0 failed to run');
    expect(text).toContain('budget: 1 statements ran longer than 200ms and were stopped');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as {
      budget: { statementMs: number; stopped: number };
      reference: { correct: number; wrong: number; unread: number; total: number };
    };
    expect(reading.budget).toEqual({ statementMs: 200, stopped: 1 });
    expect(reading.reference).toMatchObject({ correct: 0, wrong: 0, unread: 1, total: 1 });
  });

  it('reads the whole board and runs none of it when the budget is zero', async () => {
    const { corpus, reference, out } = fixture();
    const lines: string[] = [];
    const code = await main(
      [
        '--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }),
        '--corpus', corpus,
        '--reference', reference,
        '--out', out,
        '--statement-budget', '0',
      ],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    // Every gold statement of the readable graph was stopped, and the missing graph is still
    // reported as missing rather than as a budget: the two are different facts about the archive.
    expect(text).toContain('budget: 3 statements ran longer than 0ms and were stopped');
    expect(text).toContain('gold replay: 0 returned rows, 0 returned nothing, 4 failed to run');
    expect(text).toContain('(nowhere): the graph is not on disk');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as {
      budget: { statementMs: number; stopped: number };
      replay: { rows: number; empty: number; failed: number };
      reference: { correct: number; wrong: number; unread: number; total: number };
    };
    expect(reading.budget).toEqual({ statementMs: 0, stopped: 3 });
    expect(reading.replay).toMatchObject({ rows: 0, empty: 0, failed: 4 });
    expect(reading.reference).toMatchObject({ correct: 0, wrong: 0, unread: 4, total: 4 });
  });
});

describe('main', () => {
  it('reads the gold queries, then scores a published system against them', async () => {
    const { corpus, reference, out } = fixture();
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--reference', reference, '--out', out],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    // Three of the four gold queries run (one returns nothing, one graph is missing).
    expect(text).toContain('spider4sparql: 4 pairs over 2 graphs; 1 graphs on disk, 1 missing');
    expect(text).toContain('gold replay: 2 returned rows, 1 returned nothing, 1 failed to run');
    expect(text).toContain('(nowhere): the graph is not on disk');
    // The reference: one right, two wrong (one of them a parse error), one unread, out of four.
    expect(text).toContain('1 EA, 25.00% of 4');
    // Four pairs, one of them over a graph that is not on disk: the second denominator is the
    // three that could be read, which is the number a reader needs when an archive is incomplete.
    expect(text).toContain('33.33% of the 3 read');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as {
      pairs: number;
      graphsMissing: string[];
      replay: { rows: number; empty: number; failed: number };
      reference: {
        correct: number;
        wrong: number;
        unread: number;
        total: number;
        accuracy: number;
        accuracyPercent: number;
        correctOverEmpty: number;
        blankGolds: number;
        judgeable: { correct: number; scored: number; accuracyPercent: number };
      };
    };
    expect(reading.pairs).toBe(4);
    expect(reading.graphsMissing).toEqual(['nowhere']);
    expect(reading.replay).toMatchObject({ rows: 2, empty: 1, failed: 1 });
    expect(reading.reference).toMatchObject({ correct: 1, wrong: 2, unread: 1, total: 4 });
    expect(reading.reference.accuracy).toBeCloseTo(0.25, 6);
    // The artifact states the same number in the unit a leaderboard quotes, so the registry reads one
    // field and a reader does not divide by 100 by hand — or forget to.
    expect(reading.reference.accuracyPercent).toBe(25);
    // And the second denominator: the one question whose gold returns no rows is taken out, leaving
    // three that either system could be judged on, of which this row answers one.
    expect(reading.reference).toMatchObject({ blankGolds: 1, correctOverEmpty: 0 });
    expect(reading.reference.judgeable).toEqual({ correct: 1, scored: 3, accuracyPercent: 33.33 });
    expect(text).toContain('judgeable: 1 of 3 = 33.33% — excluding 1 with a blank gold (0 of those were correct by returning nothing)');
  });

  it('says how many rows a wrong answer returned, so a confident empty is visible as one', async () => {
    // "Wrong" covers two failures that need different mechanisms: an answer that returned the wrong
    // rows, and an answer that returned none. On this archive a query naming a predicate the graph
    // does not hold cannot match, so it comes back empty — and empty is what an execution comparison
    // calls equal to another empty. Without the count in the sentence, a retry aimed at the empties
    // would be aimed at a number nobody had measured.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-empty-'));
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES },
      { kg_name: 'concert_singer', question: 'How many singers?', query: COUNT },
    ]));
    const reference = join(dir, 'predictions.json');
    writeFileSync(reference, JSON.stringify([
      // Right question, impossible filter: parses, runs, returns nothing.
      {
        db_id: 'concert_singer',
        natural_language_question: 'Names of all singers.',
        predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?name WHERE { ?s :singer\\#name ?name FILTER (?name = "Zoe") }',
      },
      // Right row count by accident, wrong column: two rows against one, which is a different failure.
      {
        db_id: 'concert_singer',
        natural_language_question: 'How many singers?',
        predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?name WHERE { ?s :singer\\#name ?name }',
      },
    ]));
    const out = join(dir, 'reading.json');
    const verdicts = join(dir, 'verdicts.json');
    await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--reference', reference,
        '--out', out, '--verdicts', verdicts],
      () => undefined,
    );
    const file = readVerdicts(JSON.parse(readFileSync(verdicts, 'utf8')));
    expect(file?.verdicts[0]?.kind).toBe('wrong');
    expect(file?.verdicts[0]?.why).toBe('the answer returned no rows where the gold returned 2');
    expect(file?.verdicts[1]?.why).toBe('the answer differs from the human query: 2 rows against 1');
  });

  it('writes one verdict per pair, so two readings can be paired question by question', async () => {
    // The fixture is four questions: one right, two wrong, one whose graph is not on disk. The file
    // has to say exactly that, by index, including the sentence for the ones that are not right —
    // a reader that dropped the `why` would turn "the gold did not run" into "the model was wrong",
    // which is the confusion `run.ts` exists to avoid.
    const { corpus, reference, out } = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'sparql-verdicts-'));
    const verdicts = join(dir, 'verdicts.json');
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--reference', reference,
        '--out', out, '--verdicts', verdicts, '--label', 'an arm of this repository'],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const file = readVerdicts(JSON.parse(readFileSync(verdicts, 'utf8')));
    expect(file).toBeDefined();
    expect(file?.label).toBe('an arm of this repository');
    expect(file?.pairs).toBe(4);
    expect(file?.verdicts.map((item) => item.kind)).toEqual(['correct', 'wrong', 'wrong', 'unread']);
    // One-based, like every other pair number in the log: `pair 430` in a failure line and index 430
    // in a verdict file have to mean the same question, or a reader chasing one lands on the other.
    expect(file?.verdicts.map((item) => item.index)).toEqual([1, 2, 3, 4]);
    expect(file?.verdicts.map((item) => item.kg)).toEqual(['concert_singer', 'concert_singer', 'concert_singer', 'nowhere']);
    // A correct answer carries no sentence, and every other verdict carries one.
    expect(file?.verdicts[0]?.why).toBeUndefined();
    expect(file?.verdicts[1]?.why).toMatch(/rows|differ/i);
    expect(file?.verdicts[3]?.why).toBe('the graph is not on disk');
    expect(lines.join('\n')).toContain(`wrote ${verdicts} (4 verdicts)`);
  });

  it('writes no verdict file when no verdict file was asked for, and one without a reference row', async () => {
    // Pairing needs verdicts, and verdicts need a prediction to judge; a board read with no
    // prediction still runs, and asking for its verdicts is a request for zero of them rather than
    // an error, because the gold replay is what such a run is for.
    const { corpus } = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'sparql-verdicts-empty-'));
    const verdicts = join(dir, 'verdicts.json');
    const lines: string[] = [];
    await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--verdicts', verdicts],
      (line) => lines.push(line),
    );
    const file = readVerdicts(JSON.parse(readFileSync(verdicts, 'utf8')));
    expect(file?.verdicts).toEqual([]);
    expect(file?.pairs).toBe(4);
    // Not `gpt-3.5 zero-shot`: this run scored nobody, and a verdict file whose label names a system
    // that never ran is the misattribution `--label` was added to prevent.
    expect(file?.label).toBe('no prediction scored');
  });

  it('counts a de-escaped property as a parse error, which is why the corpus is not repaired', async () => {
    // The trap this file is written around: `:singer#name` reads like the same predicate with a
    // redundant backslash removed, and it is not — the `#` starts a comment, so the parser is left
    // holding `?s :singer` and stops. A harness that "cleans" the gold text would score this pair
    // wrong and report a model failure that is really the harness's edit.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-escape-'));
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES },
    ]));
    const reference = join(dir, 'predictions.json');
    writeFileSync(reference, JSON.stringify([
      {
        db_id: 'concert_singer',
        natural_language_question: 'Names of all singers.',
        predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?name WHERE { ?s a :singer ; :singer#name ?name }',
      },
    ]));
    const out = join(dir, 'reading.json');
    const lines: string[] = [];
    await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--reference', reference, '--out', out],
      (line) => lines.push(line),
    );
    const reading = JSON.parse(readFileSync(out, 'utf8')) as { reference: { correct: number; wrong: number } };
    expect(reading.reference).toMatchObject({ correct: 0, wrong: 1 });
    expect(lines.join('\n')).toContain('0 EA, 0.00% of 1');
  });

  it('counts a prediction that will not parse as a wrong answer, with the parser\'s sentence', async () => {
    const { corpus, reference, out } = fixture();
    const log = vi.fn();
    await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--reference', reference, '--out', out],
      log,
    );
    const reading = JSON.parse(readFileSync(out, 'utf8')) as { reference: { wrong: number } };
    expect(reading.reference.wrong).toBe(2);
  });

  it('prints a line per graph with the time it took, so a slow graph is visible while it runs', async () => {
    // Two thousand queries over graphs written by somebody else: without this line the log of a job
    // that timed out cannot say which graph it was on.
    const { corpus } = fixture();
    const lines: string[] = [];
    await main(['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus], (line) => lines.push(line));
    expect(lines.some((line) => /^\[1\/2\] concert_singer: 3 pairs in \d+\.\d+s$/.test(line))).toBe(true);
    expect(lines).toContain('[2/2] nowhere: 1 pairs, no graph on disk');
  });

  it('keeps reading the other graphs when one of them will not load', async () => {
    // The published dev archive ships one file that is truncated mid-triple. A board that aborted
    // would read nothing; a board that skipped it silently would be a number about nineteen graphs
    // presented as twenty. So the file is named, its questions are counted unread, and the rest is
    // read.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-broken-graph-'));
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES },
      { kg_name: 'truncated', question: 'Names of all singers.', query: NAMES },
    ]));
    const reference = join(dir, 'predictions.json');
    writeFileSync(reference, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'Names of all singers.', predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?name WHERE { ?s a :singer ; :singer\\#name ?name }' },
      { db_id: 'truncated', natural_language_question: 'Names of all singers.', predicted_sparql: 'SELECT ?s WHERE { ?s ?p ?o }' },
    ]));
    const out = join(dir, 'reading.json');
    const lines: string[] = [];
    await main(
      ['--kg-dir', kgDirWith({
        'spider_concert_singer.ttl': TTL,
        'spider_truncated.ttl': '<http://a> <http://b> "unterminated .\n',
      }), '--corpus', corpus, '--reference', reference, '--out', out],
      (line) => lines.push(line),
    );
    const text = lines.join('\n');
    expect(text).toContain('unreadable: truncated — ');
    expect(text).toContain('gold replay: 1 returned rows, 0 returned nothing, 1 failed to run');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as {
      graphsUnreadable: { name: string; why: string }[];
      reference: { correct: number; wrong: number; unread: number; total: number };
    };
    expect(reading.graphsUnreadable).toHaveLength(1);
    expect(reading.graphsUnreadable[0]?.name).toBe('truncated');
    expect(reading.reference).toMatchObject({ correct: 1, wrong: 0, unread: 1, total: 2 });
  });

  it('counts a pair whose gold will not parse as unread, not as a wrong answer', async () => {
    // The gold is the harness's own text. A gold query that does not run is a fault here, and
    // reporting it as the system's mistake would be the exact confusion this board exists to avoid.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-bad-gold-'));
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Broken.', query: 'SELECT WHERE {' },
    ]));
    const reference = join(dir, 'predictions.json');
    writeFileSync(reference, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'Broken.', predicted_sparql: 'SELECT ?s WHERE { ?s ?p ?o }' },
    ]));
    const out = join(dir, 'reading.json');
    const lines: string[] = [];
    await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--reference', reference, '--out', out],
      (line) => lines.push(line),
    );
    expect(lines.join('\n')).toContain('gold replay: 0 returned rows, 0 returned nothing, 1 failed to run');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as { reference: { unread: number; wrong: number; total: number } };
    expect(reading.reference).toMatchObject({ unread: 1, wrong: 0, total: 1 });
  });

  it('stops listing failures at ten and says how many more there are', async () => {
    // A board where the normaliser is wrong fails every pair, and a log with 1,034 identical lines
    // is a log nobody reads to the end.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-many-failures-'));
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify(
      Array.from({ length: 11 }, (_, index) => ({ kg_name: 'concert_singer', question: `q${String(index)}`, query: 'SELECT WHERE {' })),
    ));
    const lines: string[] = [];
    await main(['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus], (line) => lines.push(line));
    expect(lines.filter((line) => line.startsWith('  pair '))).toHaveLength(10);
    expect(lines).toContain('  … 1 more');
  });

  it('says when a prediction answers a question the corpus does not ask', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-extra-prediction-'));
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify([{ kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES }]));
    const reference = join(dir, 'predictions.json');
    writeFileSync(reference, JSON.stringify([
      { db_id: 'concert_singer', natural_language_question: 'Names of all singers.', predicted_sparql: 'SELECT ?n WHERE { ?s ?p ?o }' },
      { db_id: 'concert_singer', natural_language_question: 'A question that was dropped.', predicted_sparql: 'SELECT ?n WHERE { ?s ?p ?o }' },
    ]));
    const lines: string[] = [];
    await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--reference', reference],
      (line) => lines.push(line),
    );
    expect(lines).toContain('attribution: 0 pairs have no prediction, 1 predictions have no pair');
  });

  it('reads a prefix of the corpus when a limit is given, so two runs share a question set', async () => {
    const { corpus, out } = fixture();
    const lines: string[] = [];
    expect(await main(
      ['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus, '--limit', '2', '--out', out],
      (line) => lines.push(line),
    )).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('reading the first 2 pairs');
    expect(text).toContain('gold replay: 2 returned rows, 0 returned nothing, 0 failed to run');
    const reading = JSON.parse(readFileSync(out, 'utf8')) as { pairs: number; reference?: unknown };
    expect(reading.pairs).toBe(4);
    expect(reading.reference).toBeUndefined();
  });

  it('reports the arguments it cannot use rather than reading nothing', async () => {
    const lines: string[] = [];
    expect(await main(['--kg-dir'], (line) => lines.push(line))).toBe(2);
    expect(lines).toEqual(['--kg-dir needs a value']);
  });

  it('refuses a directory with no graphs in it', async () => {
    const dir = kgDirWith({ 'readme.txt': 'nothing' });
    await expect(main(['--kg-dir', dir, '--corpus', fixture().corpus], () => {})).rejects.toThrow(
      'no .ttl, .nt or .nq file',
    );
  });

  it('writes no file when no output path is given, and prints the reading', async () => {
    const { corpus } = fixture();
    const lines: string[] = [];
    expect(await main(['--kg-dir', kgDirWith({ 'spider_concert_singer.ttl': TTL }), '--corpus', corpus], (line) => lines.push(line))).toBe(0);
    expect(lines.some((line) => line.startsWith('gold replay:'))).toBe(true);
    expect(lines.some((line) => line.startsWith('wrote '))).toBe(false);
  });
});
