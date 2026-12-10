/**
 * The third column: does the statement run at all?
 *
 * `executable` is the leaderboard's cheapest column and the one that separates two kinds of wrong:
 * a query the engine rejects (a dialect or syntax error, which a parser can see) and a query that
 * runs and returns the wrong rows (which only execution accuracy can see). The reference
 * implementation is fifteen lines — run the statement, return 1.0, or return 0.0 on *any* exception —
 * and this port keeps that shape, including the catch-all: a timeout is a zero in the paper, so it is
 * a zero here.
 *
 * What the tests pin:
 *
 * 1. **The statement that runs is the one the reading recorded**, verbatim, and the one the product
 *    would have answered with (the first pass) — not a minority attempt.
 * 2. **A question with no statement is a zero, not a skip**, because the published denominator is
 *    every question; and a *pass* with no statement is not a zero at all — it is an artifact that
 *    cannot be asked, which is reported as `missing` and refused at the exit code.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { executableOf, executableOfReading, executableRates, main } from '../eval/graph/executable.js';
import { parseCypherBench } from '../eval/graph/cypherbench.js';

function runThat(behaviour: 'accept' | 'raise', seen?: string[]) {
  return async (statement: string) => {
    seen?.push(statement);
    if (behaviour === 'raise') throw new Error('Neo4j: Invalid input');
    return { columns: ['n'], rows: [{ n: 1 }] };
  };
}

describe('executableOf', () => {
  it('is one when the store accepts the statement and zero when it raises', async () => {
    expect(await executableOf('MATCH (n) RETURN n', runThat('accept'))).toEqual({ value: 1, outcome: 'ran' });
    expect(await executableOf('MATCH (n) RETRN n', runThat('raise'))).toEqual({ value: 0, outcome: 'failed' });
  });

  it('runs the statement it was given, byte for byte', async () => {
    const seen: string[] = [];
    const statement = "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.name = 'Bulls' RETURN p.name AS name";
    await executableOf(statement, runThat('accept', seen));
    expect(seen).toEqual([statement]);
  });

  it('counts a store that cannot be reached as not executable, the way the reference catches everything', async () => {
    const unreachable = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await executableOf('MATCH (n) RETURN n', unreachable)).toEqual({ value: 0, outcome: 'failed' });
  });
});

describe('executableRates', () => {
  it('divides by every question, refusals included', () => {
    const rates = executableRates([
      { qid: 'a', executable: 1, outcome: 'ran' },
      { qid: 'b', executable: 0, outcome: 'failed' },
      { qid: 'c', executable: 0, outcome: 'absent' },
    ]);
    expect(rates).toEqual({ executable: 1 / 3, ran: 1, failed: 1, absent: 1, total: 3 });
  });

  it('is zero rather than NaN over no questions', () => {
    expect(executableRates([])).toEqual({ executable: 0, ran: 0, failed: 0, absent: 0, total: 0 });
  });
});

describe('executableOfReading', () => {
  const gold = 'MATCH (p:Player) RETURN p.name AS name';
  const cases = parseCypherBench(JSON.stringify([
    { qid: 'q-1', graph: 'nba', nl_question: 'q1', gold_cypher: gold, answer_json: '[]' },
    { qid: 'q-2', graph: 'nba', nl_question: 'q2', gold_cypher: gold, answer_json: '[]' },
    { qid: 'q-3', graph: 'nba', nl_question: 'q3', gold_cypher: gold, answer_json: '[]' },
  ])).cases;

  it('scores a statement by whether it runs now, not by how the verdict was reached', async () => {
    // q-2 was recorded `unexecutable` and its statement does raise; q-1 passed. The column asks the
    // store, so a question recorded as failed for the wrong *rows* is executable — which is exactly
    // the distinction the column exists for.
    const reading = executableOfReading({
      graph: 'nba',
      corpus: cases,
      reading: {
        commit: 'abc1234',
        arm: 'llm-link',
        samples: 1,
        cases: [],
        details: [
          { qid: 'q-1', outcome: 'failed', statement: 'MATCH (p:Player) RETURN p.name AS name' },
          { qid: 'q-2', outcome: 'unexecutable', statement: 'MATCH (p:Player) RETRN p.name' },
          { qid: 'q-3', outcome: 'rejected' },
        ],
      },
      run: async (statement: string) => {
        if (statement.includes('RETRN')) throw new Error('Invalid input');
        return { columns: ['name'], rows: [{ name: 'Kareem' }] };
      },
    });
    const result = await reading;
    expect(result.rates).toEqual({ executable: 1 / 3, ran: 1, failed: 1, absent: 1, total: 3 });
    expect(result.samples.map((sample) => sample.outcome)).toEqual(['ran', 'failed', 'absent']);
    expect(result.missing).toEqual([]);
    expect(result.commit).toBe('abc1234');
    expect(result.passes).toBe(1);
  });

  it('reports a pass with no statement as missing rather than as a zero', async () => {
    // The artifact predates the `statement` field: it cannot be asked this question at all, and a
    // zero would say the product wrote a query that did not run.
    const result = await executableOfReading({
      graph: 'nba',
      corpus: cases.slice(0, 1),
      reading: { cases: [], details: [{ qid: 'q-1', outcome: 'passed' }] },
      run: runThat('accept'),
    });
    expect(result.missing).toEqual(['q-1']);
    expect(result.rates.total).toBe(0);
    expect(result.rates.executable).toBe(0);
    expect(result).not.toHaveProperty('commit');
  });

  it('treats a question the artifact does not mention at all as missing', async () => {
    // `details` absent entirely is the oldest shape, and a qid missing from it is a run that lost a
    // question: both are "cannot be asked", not "answered nothing".
    const noDetails = await executableOfReading({
      graph: 'nba',
      corpus: cases.slice(0, 1),
      reading: { cases: [] },
      run: runThat('accept'),
    });
    expect(noDetails.missing).toEqual(['q-1']);
    const partial = await executableOfReading({
      graph: 'nba',
      corpus: cases.slice(0, 2),
      reading: { cases: [], details: [{ qid: 'q-2', outcome: 'rejected' }] },
      run: runThat('accept'),
    });
    expect(partial.missing).toEqual(['q-1']);
    expect(partial.rates).toEqual({ executable: 0, ran: 0, failed: 0, absent: 1, total: 1 });
  });

  it('prefers the first pass\'s statement over a minority attempt', async () => {
    const seen: string[] = [];
    await executableOfReading({
      graph: 'nba',
      corpus: cases.slice(0, 1),
      reading: {
        cases: [],
        details: [{
          qid: 'q-1',
          outcome: 'passed',
          statement: 'MATCH (p:Player) RETURN p.name AS name',
          firstFailure: { query: 'MATCH (p:Player) RETRN p.name' },
        }],
      },
      run: runThat('accept', seen),
    });
    expect(seen).toEqual(['MATCH (p:Player) RETURN p.name AS name']);
  });
});

describe('main', () => {
  const archive = {
    entities: [{ eid: 'Player#1', label: 'Player', name: 'Kareem', properties: {} }],
    relations: [],
  };
  const corpus = [{
    qid: 'q-1',
    graph: 'nba',
    nl_question: 'Which players are there?',
    gold_cypher: 'MATCH (p:Player) RETURN p.name AS name',
    answer_json: '[["Kareem"]]',
  }];

  function fixtures(reading: unknown): { corpusPath: string; kgPath: string; readingPath: string } {
    const directory = mkdtempSync(join(tmpdir(), 'executable-'));
    const corpusPath = join(directory, 'test.json');
    const kgPath = join(directory, 'nba_simplekg.json');
    const readingPath = join(directory, 'real-nba.json');
    writeFileSync(corpusPath, JSON.stringify(corpus));
    writeFileSync(kgPath, JSON.stringify(archive));
    writeFileSync(readingPath, JSON.stringify(reading));
    return { corpusPath, kgPath, readingPath };
  }

  it('prints usage when an argument is missing, rather than throwing', async () => {
    const lines: string[] = [];
    expect(await main(['--corpus', 'x.json'], {}, (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('usage: executable');
  });

  it('refuses a graph the released test set does not cover', async () => {
    const { corpusPath, kgPath, readingPath } = fixtures({ cases: [], details: [] });
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--kg', kgPath, '--graph', 'wikidata'], {}, () => undefined)).toBe(2);
  });

  it('runs the statement on the in-process engine and writes the column', async () => {
    const { corpusPath, kgPath, readingPath } = fixtures({
      graph: 'nba',
      commit: 'abc1234',
      cases: [{ qid: 'q-1', correct: true }],
      details: [{ qid: 'q-1', outcome: 'passed', statement: 'MATCH (p:Player) RETURN p.name AS name' }],
    });
    const out = join(mkdtempSync(join(tmpdir(), 'executable-out-')), 'executable-nba.json');
    const lines: string[] = [];
    const code = await main(['--corpus', corpusPath, '--reading', readingPath, '--kg', kgPath, '--graph', 'nba', '--out', out], {}, (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('executable 100.00% over 1 of 1 questions');
    const written = JSON.parse(readFileSync(out, 'utf8')) as { rates: { executable: number } };
    expect(written.rates.executable).toBe(1);
  });

  it('exits non-zero when the reading cannot be asked about every question', async () => {
    const { corpusPath, kgPath, readingPath } = fixtures({
      cases: [{ qid: 'q-1', correct: true }],
      details: [{ qid: 'q-1', outcome: 'passed' }],
    });
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--kg', kgPath, '--graph', 'nba'], {}, () => undefined)).toBe(1);
  });

  it('refuses to measure without a store, and prints through the console when given no sink', async () => {
    const { corpusPath, readingPath } = fixtures({ cases: [{ qid: 'q-1' }], details: [] });
    const lines: string[] = [];
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--graph', 'nba'], {}, (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('NEO4J_PASSWORD is required');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main(['--corpus', 'x.json'], {})).toBe(2);
      expect(spy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });
});
