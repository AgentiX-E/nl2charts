/**
 * Fidelity, and the four outcomes it must not confuse.
 *
 * The instrument answers one question — does the engine reproduce the answer the benchmark shipped
 * for the *human* query — but the four ways it can fail are different findings, and a report that
 * merges them is not worth reading:
 *
 * - `refused` is a dialect gap the pipeline states (a construct it does not support);
 * - `failed` is a gap the engine states (parse, bind, type);
 * - `disagreed` is the dangerous one: the query ran and the bag of rows differed, which looks like
 *   a correct measurement until someone reads the count;
 * - `agreed` is the only outcome that licenses a comparison.
 *
 * The outcome classification is tested against a stub runner at the engine boundary — the thing
 * under test is *our* classification, not Kuzu's parser. The `main` test at the bottom runs the
 * real adapter over a two-node archive, so the end-to-end path is exercised on a real engine and a
 * real file, not on a stub.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fidelityRates, main, measureFidelity } from '../eval/graph/fidelity.js';
import type { CypherBenchCase } from '../eval/graph/cypherbench.js';

function benchCase(overrides: Partial<CypherBenchCase> = {}): CypherBenchCase {
  return {
    qid: 'q-1',
    graph: 'nba',
    question: 'How many players are there?',
    gold: 'MATCH (p:Player) RETURN count(p)',
    answer: [[2]],
    ...overrides,
  };
}

describe('measureFidelity', () => {
  it('agrees when the engine returns the shipped answer', async () => {
    const report = await measureFidelity('nba', [benchCase()], async () => ({
      columns: ['count(p)'],
      rows: [{ 'count(p)': 2 }],
    }));
    expect(report).toMatchObject({ graph: 'nba', total: 1, executed: 1, agreed: 1, refused: 0, failed: 0 });
  });

  it('records a refusal with the pipeline\'s own code, separately from an engine failure', async () => {
    const report = await measureFidelity('nba', [benchCase()], async () => {
      const error = new Error('CALL {} is not supported') as Error & { code?: string };
      error.code = 'NL2C_E_NOT_SUPPORTED';
      throw error;
    });
    expect(report).toMatchObject({ executed: 0, agreed: 0, refused: 1, failed: 0 });
    expect(report.samples[0]).toEqual({
      qid: 'q-1', outcome: 'refused', detail: 'CALL {} is not supported',
    });
  });

  it('records an engine failure with its first line, so a report can be read without a log', async () => {
    const report = await measureFidelity('nba', [benchCase()], async () => {
      throw new Error('Parser exception: Invalid input <CALL {>\nsecond line');
    });
    expect(report).toMatchObject({ refused: 0, failed: 1 });
    expect(report.samples[0]?.detail).toBe('Parser exception: Invalid input <CALL {>');
  });

  it('records a disagreement with the rule that failed, because "wrong" alone is not a finding', async () => {
    const report = await measureFidelity('nba', [benchCase()], async () => ({
      columns: ['count(p)'],
      rows: [{ 'count(p)': 3 }],
    }));
    expect(report).toMatchObject({ executed: 1, agreed: 0 });
    expect(report.samples[0]).toEqual({ qid: 'q-1', outcome: 'disagreed', detail: 'multiset' });
  });

  it('reads ORDER BY from the gold text, so a reversed ordered answer disagrees', async () => {
    const ordered = benchCase({ gold: 'MATCH (p:Player) RETURN p.name ORDER BY p.name', answer: [['a'], ['b']] });
    const reversed = await measureFidelity('nba', [ordered], async () => ({
      columns: ['p.name'],
      rows: [{ 'p.name': 'b' }, { 'p.name': 'a' }],
    }));
    expect(reversed.agreed).toBe(0);
    const same = await measureFidelity('nba', [ordered], async () => ({
      columns: ['p.name'],
      rows: [{ 'p.name': 'a' }, { 'p.name': 'b' }],
    }));
    expect(same.agreed).toBe(1);
  });

  it('projects rows in the engine\'s column order, not the object\'s key order', async () => {
    const twoColumns = benchCase({ answer: [['a', 1]] });
    const report = await measureFidelity('nba', [twoColumns], async () => ({
      columns: ['name', 'score'],
      rows: [{ score: 1, name: 'a' }],
    }));
    expect(report.agreed).toBe(1);
  });

  it('survives an empty shard without dividing by zero', async () => {
    const report = await measureFidelity('nba', [], async () => ({ columns: [], rows: [] }));
    expect(report).toMatchObject({ total: 0, executed: 0, agreed: 0 });
    expect(fidelityRates(report)).toEqual({ cover: 0, agreement: 0 });
  });
});

describe('fidelityRates', () => {
  it('separates coverage from agreement, because the two gaps are different findings', () => {
    expect(fidelityRates({
      graph: 'nba', total: 10, executed: 8, agreed: 6, refused: 1, failed: 1, samples: [],
    })).toEqual({ cover: 0.8, agreement: 0.75 });
  });
});

describe('main', () => {
  const archive = {
    entities: [
      { eid: 'Player#1', label: 'Player', name: 'Kareem', properties: {} },
      { eid: 'Player#2', label: 'Player', name: 'Magic', properties: {} },
    ],
    relations: [],
  };
  const corpus = [{
    qid: 'q-1',
    graph: 'nba',
    nl_question: 'Which players are there?',
    gold_cypher: 'MATCH (p:Player) RETURN p.name AS name',
    answer_json: '[["Kareem"],["Magic"]]',
  }];

  function writeFixtures(): { corpusPath: string; kgPath: string } {
    const directory = mkdtempSync(join(tmpdir(), 'cypherbench-'));
    const corpusPath = join(directory, 'test.json');
    const kgPath = join(directory, 'nba_simplekg.json');
    writeFileSync(corpusPath, JSON.stringify(corpus));
    writeFileSync(kgPath, JSON.stringify(archive));
    return { corpusPath, kgPath };
  }

  it('runs the gold query through the real adapter and exits zero when every answer reproduces', async () => {
    const { corpusPath, kgPath } = writeFixtures();
    const lines: string[] = [];
    const code = await main(['--corpus', corpusPath, '--kg', kgPath, '--graph', 'nba'], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines[0]).toBe('graph nba: 1/1 agreed with the released answers');
  });

  it('exits one when an answer does not reproduce, so a shard cannot be read as clean by accident', async () => {
    const { corpusPath } = writeFixtures();
    const directory = mkdtempSync(join(tmpdir(), 'cypherbench-'));
    const kgPath = join(directory, 'nba_simplekg.json');
    writeFileSync(kgPath, JSON.stringify({ entities: [], relations: [] }));
    const lines: string[] = [];
    const code = await main(['--corpus', corpusPath, '--kg', kgPath, '--graph', 'nba'], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('0/1 agreed');
  });

  it('refuses a graph the released test set does not cover, and says so instead of measuring nothing', async () => {
    const { corpusPath, kgPath } = writeFixtures();
    const lines: string[] = [];
    expect(await main(['--corpus', corpusPath, '--kg', kgPath, '--graph', 'wikidata'], (line) => lines.push(line))).toBe(2);
    expect(lines).toEqual(['not a released graph: wikidata']);
  });

  it('prints usage rather than throwing when an argument is missing', async () => {
    const lines: string[] = [];
    expect(await main(['--corpus', 'x.json'], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('usage: fidelity');
  });
});

describe('measureFidelity — a thrown value that is not an Error', () => {
  it('reports a bare string as a failure with the string as its detail', async () => {
    const report = await measureFidelity('nba', [benchCase()], async () => {
      throw 'engine said no';
    });
    expect(report).toMatchObject({ failed: 1, refused: 0 });
    expect(report.samples[0]?.detail).toBe('engine said no');
  });
});

describe('isEntry', () => {
  it('is true only when the module is the program, so a test import never runs the CLI', async () => {
    const { isEntry } = await import('../eval/graph/fidelity.js');
    expect(isEntry(undefined, 'file:///anything')).toBe(false);
    expect(isEntry('/tmp/a.ts', 'file:///tmp/a.ts')).toBe(true);
    expect(isEntry('/tmp/a.ts', 'file:///tmp/b.ts')).toBe(false);
  });
});

describe('main — the default log', () => {
  it('writes to the console when a caller passes no sink', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main([])).toBe(2);
      expect(spy).toHaveBeenCalledWith('usage: fidelity --corpus test.json --kg nba_simplekg.json --graph nba');
    } finally {
      spy.mockRestore();
    }
  });
});
