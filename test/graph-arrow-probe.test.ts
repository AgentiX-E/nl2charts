import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  main,
  reverseDirectedArrows,
  runArrowProbe,
  summarizeArrowProbe,
} from '../eval/graph/arrow-probe.js';
import type { ArrowProbeDetail } from '../eval/graph/arrow-probe.js';
import type { CypherBenchCase } from '../eval/graph/cypherbench.js';

describe('reverseDirectedArrows', () => {
  it('flips right- and left-pointing relationship patterns', () => {
    expect(reverseDirectedArrows('MATCH (a:`Person`)-[:`knows`]->(b:`Person`) RETURN b.name')).toBe(
      'MATCH (a:`Person`)<-[:`knows`]-(b:`Person`) RETURN b.name',
    );
    expect(reverseDirectedArrows('MATCH (n:`AircraftModel`)<-[r0:`involves`]-(m0:`FlightAccident`) RETURN n.name')).toBe(
      'MATCH (n:`AircraftModel`)-[r0:`involves`]->(m0:`FlightAccident`) RETURN n.name',
    );
  });

  it('flips every segment of a chain, including quantifiers', () => {
    expect(reverseDirectedArrows('MATCH (a)-[:`R`]->(b)-[:`S`*1..2]->(c) RETURN c')).toBe(
      'MATCH (a)<-[:`R`]-(b)<-[:`S`*1..2]-(c) RETURN c',
    );
  });

  it('leaves undirected patterns alone and returns undefined when nothing points', () => {
    expect(reverseDirectedArrows('MATCH (a)-[:`related`]-(b) RETURN a')).toBeUndefined();
    expect(reverseDirectedArrows('MATCH (a)<-[:`R`]->(b) RETURN a')).toBeUndefined();
    expect(reverseDirectedArrows('RETURN 1')).toBeUndefined();
  });

  it('does not touch a pattern written inside a string literal', () => {
    expect(reverseDirectedArrows("MATCH (a)-[:`R`]->(b) WHERE a.note = '(x)-[:`T`]->(y)' RETURN a")).toBe(
      "MATCH (a)<-[:`R`]-(b) WHERE a.note = '(x)-[:`T`]->(y)' RETURN a",
    );
    expect(reverseDirectedArrows("RETURN '(x)-[:`T`]->(y)'")).toBeUndefined();
  });

  it('keeps properties on nodes and the relationship text intact while flipping', () => {
    expect(
      reverseDirectedArrows("MATCH (m:`Team` {`name`: 'Sacramento Kings'})-[r:playsFor]->(p:`Player`) RETURN p"),
    ).toBe("MATCH (m:`Team` {`name`: 'Sacramento Kings'})<-[r:playsFor]-(p:`Player`) RETURN p");
  });
});

describe('runArrowProbe', () => {
  const bench = (qid: string, gold: string, answer: unknown[][]): CypherBenchCase => ({
    qid,
    graph: 'nba',
    question: qid,
    gold,
    answer,
  });

  it('adopts only non-empty reversals and scores them against the gold answer', async () => {
    const q = (type: string) => `MATCH (a)-[:${type}]->(b) RETURN a`;
    const corpus = [
      bench('fixed', q('R1'), [[1]]),
      bench('wrong', q('R2'), [[2]]),
      bench('empty', q('R3'), [[3]]),
      bench('noarrow', 'MATCH (a)-[:U]-(b) RETURN a', [[4]]),
      bench('error', q('R5'), [[5]]),
      bench('passed', q('R6'), [[6]]),
    ];
    const details: ArrowProbeDetail[] = [
      { qid: 'fixed', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: q('R1') },
      { qid: 'wrong', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: q('R2') },
      { qid: 'empty', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: q('R3') },
      { qid: 'noarrow', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: 'MATCH (a)-[:U]-(b) RETURN a' },
      { qid: 'error', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: q('R5') },
      { qid: 'passed', outcome: 'passed', statement: q('R6') },
      { qid: 'flow', outcome: 'rejected', errorCode: 'NL2C_E_INVALID_INPUT' },
      { qid: 'missing', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT' },
      { qid: 'nobench', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: q('R7') },
    ];
    const fakeRun = async (statement: string) => {
      if (statement.includes('R7')) return { columns: ['a'], rows: [{ a: 7 }] };
      if (statement.includes('R1')) return { columns: ['a'], rows: [{ a: 1 }] };
      if (statement.includes('R2')) return { columns: ['a'], rows: [{ a: 99 }] };
      if (statement.includes('R3')) return { columns: ['a'], rows: [] };
      throw new Error('engine failed');
    };
    const result = await runArrowProbe({
      readings: [{ graph: 'nba', details }],
      corpus,
      runFor: () => fakeRun,
    });
    const byQid = new Map(result.outcomes.map((outcome) => [outcome.qid, outcome]));
    expect(byQid.get('fixed')?.status).toBe('fixed');
    expect(byQid.get('wrong')?.status).toBe('adopted-wrong');
    expect(byQid.get('empty')?.status).toBe('still-empty');
    expect(byQid.get('error')?.status).toBe('error');
    expect(byQid.get('noarrow')?.status).toBe('no-arrows');
    expect(byQid.get('missing')?.status).toBe('absent');
    expect(byQid.get('nobench')?.status).toBe('error');
    expect(byQid.get('nobench')?.detail).toMatch(/no gold answer/);
    expect(byQid.has('passed')).toBe(false);
    expect(result.summary.total).toBe(6);
    expect(result.summary.empties).toBe(7);
    expect(result.summary.attempted).toBe(5);
    expect(result.summary.fixed).toBe(1);
    expect(result.summary.adopted).toBe(2);
    expect(result.summary.adoptedWrong).toBe(1);
    expect(result.summary.stillEmpty).toBe(1);
    expect(result.summary.errors).toBe(2);
    expect(result.summary.noArrows).toBe(1);
    expect(result.summary.absent).toBe(1);
    expect(result.summary.gainPp).toBeCloseTo(100 / 6, 4);
  });

  it('marks graphs without a local store as uncovered rather than as zeros', async () => {
    const corpus = [bench('a', 'MATCH (a)-[:R]->(b) RETURN a', [[1]])];
    const details: ArrowProbeDetail[] = [
      { qid: 'a', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: 'MATCH (a)-[:R]->(b) RETURN a' },
    ];
    const result = await runArrowProbe({
      readings: [{ graph: 'nba', details }],
      corpus,
      runFor: () => undefined,
    });
    expect(result.outcomes).toEqual([]);
    expect(result.summary.attempted).toBe(0);
    expect(result.summary.uncoveredEmpties).toBe(1);
    expect(result.summary.coveredGraphs).toEqual([]);
    expect(result.summary.uncoveredGraphs).toEqual(['nba']);
  });

  it('summarises a list of outcomes over an arbitrary denominator', async () => {
    const summary = summarizeArrowProbe(
      [
        { graph: 'nba', qid: 'a', status: 'fixed', rows: 1 },
        { graph: 'nba', qid: 'b', status: 'adopted-wrong', rows: 2 },
        { graph: 'nba', qid: 'c', status: 'still-empty', rows: 0 },
        { graph: 'nba', qid: 'd', status: 'error', rows: 0 },
        { graph: 'nba', qid: 'e', status: 'no-arrows' },
        { graph: 'nba', qid: 'f', status: 'absent' },
      ],
      { total: 100, empties: 5, coveredGraphs: ['nba'], uncoveredGraphs: [], uncoveredEmpties: 0 },
    );
    expect(summary.fixed).toBe(1);
    expect(summary.adopted).toBe(2);
    expect(summary.adoptedWrong).toBe(1);
    expect(summary.attempted).toBe(4);
    expect(summary.gainPp).toBeCloseTo(1, 5);
    expect(summary.p).toBe(1);
  });

  it('reports zero gain when the denominator is empty', () => {
    const summary = summarizeArrowProbe([], {
      total: 0,
      empties: 0,
      coveredGraphs: [],
      uncoveredGraphs: [],
      uncoveredEmpties: 0,
    });
    expect(summary.gainPp).toBe(0);
  });
});

describe('the arrow-probe command line', () => {
  const directories: string[] = [];
  afterEach(() => {
    while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('refuses a line missing the shard directory, corpus or kg syntax', async () => {
    await expect(main([])).rejects.toThrow(/usage: arrow-probe/);
    await expect(main(['--shards', 'x', '--corpus', 'y', '--kg', 'bad'])).rejects.toThrow(/graph=path/);
  });

  it('runs the replay over a shard and a local store and writes the outcome', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'arrow-probe-'));
    directories.push(directory);
    const corpusPath = join(directory, 'test.json');
    const kgPath = join(directory, 'nba_simplekg.json');
    const shards = join(directory, 'shards');
    const out = join(directory, 'out.json');
    writeFileSync(corpusPath, JSON.stringify([{
      qid: 'q-1',
      graph: 'nba',
      nl_question: 'Which players are there?',
      gold_cypher: 'MATCH (p:Player) RETURN p.name AS name',
      answer_json: '[["Jordan"]]',
    }]));
    writeFileSync(kgPath, JSON.stringify({
      entities: [
        { eid: 'Player#1', label: 'Player', name: 'Kareem', properties: {} },
        { eid: 'Player#2', label: 'Player', name: 'Jordan', properties: {} },
      ],
      relations: [{ rid: 'r1', label: 'R', subj_id: 'Player#1', obj_id: 'Player#2', properties: {} }],
    }));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(shards, { recursive: true });
    writeFileSync(join(shards, 'real-nba.json'), JSON.stringify({
      graph: 'nba',
      details: [
        { qid: 'q-1', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: "MATCH (p:Player {name: 'Kareem'})<-[:R]-(q:Player) RETURN q.name AS name" },
        { qid: 'q-2', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT' },
      ],
    }));
    writeFileSync(join(shards, 'real-movie.json'), JSON.stringify({
      graph: 'movie',
      details: [{ qid: 'q-3', outcome: 'rejected', errorCode: 'NL2C_E_EMPTY_RESULT', statement: 'MATCH (a)-[:R]->(b) RETURN a' }],
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await main(['--shards', shards, '--corpus', corpusPath, '--kg', `nba=${kgPath}`, '--out', out]);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      summary: { empties: number; fixed: number; absent: number; total: number; uncoveredEmpties: number; uncoveredGraphs: string[] };
    };
    expect(written.summary.total).toBe(1);
    expect(written.summary.empties).toBe(3);
    expect(written.summary.fixed).toBe(1);
    expect(written.summary.absent).toBe(1);
    expect(written.summary.uncoveredEmpties).toBe(1);
    expect(written.summary.uncoveredGraphs).toEqual(['movie']);
    expect(log).toHaveBeenCalled();
  });
});
