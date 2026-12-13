/**
 * The free pass as a tool: the corrections that rewrite text, measured on a fixed answer file.
 *
 * Two things are asserted here and they are different in kind. The first is that the pass cannot
 * spend money — it is handed a provider that throws, so a turn would be a crash rather than a bill,
 * and the report's call count is zero by construction rather than by observation. The second is that
 * the file it writes is the file the scorer will read: the same published shape, one row per
 * question, paired by the question rather than by the row's own `index` claim.
 *
 * The fixture is the measured failure at two rows: a statement that names the class the published
 * ontology spells (`…/concert#concert`) over a graph that holds `…/concert`, and one that was
 * already right and must come back byte-identical.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CORPUS } from '../eval/text2sparql/run.js';
import {
  main,
  normaliseAnswers,
  onFailure,
  parseNormaliseArgs,
  refusingProvider,
} from '../eval/text2sparql/normalise.js';

const BASE = 'http://valuenet/ontop/';

const GRAPH = [
  `<${BASE}concert/1> a <${BASE}concert> .`,
  `<${BASE}concert/1> <${BASE}concert#concert_name> "Wacken" .`,
  `<${BASE}concert/1> <${BASE}concert#ref-stadium_id> <${BASE}stadium/1> .`,
  `<${BASE}stadium/1> a <${BASE}stadium> .`,
  `<${BASE}stadium/1> <${BASE}stadium#stadium_name> "Stade de France" .`,
  '',
].join('\n');

/** The published ontology's spelling of the class, which this graph does not hold. */
const WRITTEN =
  `PREFIX c: <${BASE}concert#> PREFIX s: <${BASE}stadium#> `
  + 'SELECT ?stadium WHERE { ?concert a c:concert . ?concert c:ref-stadium_id ?stadium . ?stadium a s:stadium }';

/**
 * The same question, written with the spelling the graph holds: nothing to repair.
 *
 * Spelled as a full IRI on purpose. `PREFIX s: <…/stadium#>` with `s:stadium` resolves to
 * `…/stadium#stadium`, which is the *first* failure again — a fixture whose control case is the
 * treatment case cannot tell "the rule fired once" from "the rule fires everywhere".
 */
const RIGHT = `SELECT ?stadium WHERE { ?stadium a <${BASE}stadium> }`;

interface Fixture {
  readonly dir: string;
  readonly kgDir: string;
  readonly corpus: string;
  readonly answers: string;
  readonly out: string;
}

function fixture(rows: readonly string[]): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'sparql-normalise-'));
  const kgDir = join(dir, 'kg');
  const corpus = join(dir, 'corpus.json');
  const answers = join(dir, 'answers.json');
  // The archive unrolls one directory deep and prefixes every file with `spider_`; the walk here
  // sees the same shape, because the naming rule is what a fixture would otherwise not exercise.
  const kg = join(kgDir, 'spider4sparql', 'kg');
  mkdirSync(kg, { recursive: true });
  writeFileSync(join(kg, 'spider_concert_singer.ttl'), GRAPH);
  writeFileSync(corpus, JSON.stringify([
    { kg_name: 'concert_singer', question: 'Which stadium hosted each concert?', query: `SELECT ?stadium WHERE { ?concert <${BASE}concert#ref-stadium_id> ?stadium }` },
    { kg_name: 'concert_singer', question: 'List the stadiums.', query: 'SELECT ?s WHERE { ?s a <http://valuenet/ontop/stadium> }' },
  ]));
  writeFileSync(answers, JSON.stringify(rows.map((query, offset) => ({
    index: offset + 1,
    db_id: 'concert_singer',
    natural_language_question: offset === 0 ? 'Which stadium hosted each concert?' : 'List the stadiums.',
    predicted_sparql: query,
    refused: query.trim() === '',
  }))));
  return { dir, kgDir, corpus, answers, out: join(dir, 'corrected.json') };
}

describe('parsing the pass`s arguments', () => {
  const base = ['--kg-dir', 'kg', '--answers', 'a.json', '--out', 'o.json'];

  it('requires the three paths it cannot invent', () => {
    expect(() => parseNormaliseArgs(base.slice(2))).toThrow(/--kg-dir is required/u);
    expect(() => parseNormaliseArgs(['--kg-dir', 'kg', '--out', 'o.json'])).toThrow(/--answers is required/u);
    expect(() => parseNormaliseArgs(['--kg-dir', 'kg', '--answers', 'a.json'])).toThrow(/--out is required/u);
  });

  it('takes the arm`s defaults, so both tools read one corpus the same way', () => {
    const args = parseNormaliseArgs(base);
    expect(args.corpus).toBe(DEFAULT_CORPUS);
    expect(args.maxTokens).toBe(512);
    expect(args.concurrency).toBe(4);
  });

  it('reads the budget in the unit a person writes it in', () => {
    expect(parseNormaliseArgs([...base, '--statement-budget', '1.5']).statementMs).toBe(1500);
  });

  it('refuses a flag it does not know rather than ignoring it', () => {
    expect(() => parseNormaliseArgs([...base, '--repair', 'true'])).toThrow(/unknown flag/u);
    expect(() => parseNormaliseArgs([...base, 'extra'])).toThrow(/unexpected argument/u);
    expect(() => parseNormaliseArgs(['--kg-dir'])).toThrow(/needs a value/u);
    expect(() => parseNormaliseArgs([...base, '--max-tokens', '0'])).toThrow(/--max-tokens/u);
    expect(() => parseNormaliseArgs([...base, '--concurrency', '0'])).toThrow(/--concurrency/u);
    expect(() => parseNormaliseArgs([...base, '--statement-budget', 'soon'])).toThrow(/statement-budget/u);
  });
});

describe('the provider the pass is given', () => {
  it('throws rather than answering, so a turn cannot be paid for by accident', () => {
    expect(() => refusingProvider().complete({ messages: [] } as never)).toThrow(/makes no calls/u);
  });
});

describe('the entry point a script calls', () => {
  it('runs the pass and returns zero, printing its own progress', async () => {
    const files = fixture([WRITTEN, RIGHT]);
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    try {
      // No `log` is passed, so the default one runs: that is the branch a dispatch takes, and the
      // one a test that always injects a sink would never execute.
      const code = await main([
        '--kg-dir', files.kgDir, '--corpus', files.corpus,
        '--answers', files.answers, '--out', files.out,
      ]);
      expect(code).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(printed.join('\n')).toContain('repair: 2 answers executed');
    expect(printed.some((line) => line.includes('wrote '))).toBe(true);
  });

  it('turns a thrown message into one line and a non-zero exit', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(onFailure(new Error('the archive is not here'))).toBe(1);
      expect(spy).toHaveBeenCalledWith('the archive is not here');
      // A thrown string is not an Error, and a failure path that assumed one would print
      // "undefined" at exactly the moment a person needs the reason.
      expect(onFailure('no graph')).toBe(1);
      expect(spy).toHaveBeenLastCalledWith('no graph');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('normalising a fixed answer file', () => {
  it('rewrites the name the graph does not hold and adopts the statement that answers', async () => {
    const files = fixture([WRITTEN, RIGHT]);
    const report = await normaliseAnswers({
      kgDir: files.kgDir,
      corpus: files.corpus,
      answers: files.answers,
      out: files.out,
      maxTokens: 512,
      concurrency: 2,
      log: () => undefined,
    });
    expect(report.executed).toBe(2);
    expect(report.failed).toBe(0);
    expect(report.patched).toBe(0);
    expect(report.vocabularyProposed).toBe(1);
    expect(report.vocabularyPatched).toBe(1);
    // The point of the tool: no turn was taken, and one statement was rewritten anyway.
    expect(report.calls).toBe(0);
    expect(report.emptyAsked).toBe(0);
    const written = JSON.parse(readFileSync(files.out, 'utf8')) as { predicted_sparql: string }[];
    expect(written[0]!.predicted_sparql).toContain(`<${BASE}concert>`);
    expect(written[0]!.predicted_sparql).not.toContain(`<${BASE}concert#concert>`);
    // The answer that was already right is untouched, byte for byte.
    expect(written[1]!.predicted_sparql).toBe(RIGHT);
  });

  it('writes its own report beside the answers, with the rows left out', async () => {
    const files = fixture([WRITTEN, RIGHT]);
    await normaliseAnswers({
      kgDir: files.kgDir,
      corpus: files.corpus,
      answers: files.answers,
      out: files.out,
      maxTokens: 512,
      concurrency: 1,
      log: () => undefined,
    });
    const reading = JSON.parse(readFileSync(files.out.replace(/\.json$/u, '-reading.json'), 'utf8')) as {
      vocabularyPatched: number;
      calls: number;
    };
    expect(reading.vocabularyPatched).toBe(1);
    expect(reading.calls).toBe(0);
  });

  it('pairs by the question, so a renumbered answer file is not read as a different one', async () => {
    const files = fixture([WRITTEN, RIGHT]);
    // The rows are in the file in the opposite order and numbered the opposite way. A reader that
    // trusted `index` would rewrite the answer to the wrong question, and the report would still add
    // up, which is the kind of defect a count cannot see.
    const rows = JSON.parse(readFileSync(files.answers, 'utf8')) as Record<string, unknown>[];
    writeFileSync(files.answers, JSON.stringify([{ ...rows[1]!, index: 1 }, { ...rows[0]!, index: 2 }]));
    const report = await normaliseAnswers({
      kgDir: files.kgDir,
      corpus: files.corpus,
      answers: files.answers,
      out: files.out,
      maxTokens: 512,
      concurrency: 1,
      log: () => undefined,
    });
    expect(report.vocabularyPatched).toBe(1);
    const written = JSON.parse(readFileSync(files.out, 'utf8')) as {
      natural_language_question: string;
      predicted_sparql: string;
    }[];
    const repaired = written.find((row) => row.natural_language_question === 'Which stadium hosted each concert?');
    expect(repaired?.predicted_sparql).toContain(`<${BASE}concert>`);
    const untouched = written.find((row) => row.natural_language_question === 'List the stadiums.');
    expect(untouched?.predicted_sparql).toBe(RIGHT);
  });

  it('says so when the answer file and the corpus disagree about how many questions there are', async () => {
    const files = fixture([WRITTEN]);
    const lines: string[] = [];
    await normaliseAnswers({
      kgDir: files.kgDir,
      corpus: files.corpus,
      answers: files.answers,
      out: files.out,
      maxTokens: 512,
      concurrency: 1,
      log: (line) => lines.push(line),
    });
    expect(lines.some((line) => /1 questions have no answer/u.test(line))).toBe(true);
  });
});
