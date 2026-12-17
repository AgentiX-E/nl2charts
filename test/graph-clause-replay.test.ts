import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  main,
  mcnemarExact,
  mergeReplayReadings,
  parseArgs,
  parseRecordedReading,
  replayClauseNormaliser,
} from '../eval/graph/clause-replay.js';
import type { ReplayReading } from '../eval/graph/clause-replay.js';
import type { EngineRows } from '../eval/graph/fidelity.js';

const SCHEMA = JSON.stringify({
  name: 'test',
  entities: [{ label: 'Character', properties: { name: 'str', tags: 'list[str]', born: 'date' } }],
  relations: [],
});

interface CaseSpec {
  readonly qid: string;
  readonly question: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly outcome: string;
  readonly statement?: string;
}

function corpusJson(cases: readonly CaseSpec[]): string {
  return JSON.stringify(cases.map((one) => ({
    qid: one.qid,
    graph: 'nba',
    gold_cypher: one.gold,
    nl_question: one.question,
    answer_json: JSON.stringify(one.answer),
  })));
}

function readingJson(cases: readonly CaseSpec[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    arm: 'test-arm',
    model: 'model-x',
    commit: 'abc123',
    samples: 3,
    details: cases.map((one) => ({
      qid: one.qid,
      outcome: one.outcome,
      ...(one.statement === undefined ? {} : { statement: one.statement }),
    })),
    ...extra,
  });
}

const TOP_K = "MATCH (t:`Team`) WHERE t.`name` IN ['A', 'B'] RETURN t.`name`, t.`size` ORDER BY t.`size` DESC LIMIT 1";
const TOP_K_SQL = 'MATCH (_k1:`Team` {`name`: \'A\'}), (_k2:`Team` {`name`: \'B\'}) '
  + 'RETURN CASE WHEN _k1.`size` > _k2.`size` THEN _k1.`name` ELSE _k2.`name` END AS answer';

function rowsOf(values: readonly (readonly unknown[])[]): EngineRows {
  return {
    columns: values.length === 0 ? [] : values[0]!.map((_, index) => `c${String(index)}`),
    rows: values.map((row) => Object.fromEntries(row.map((cell, index) => [`c${String(index)}`, cell]))),
  };
}

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clause-replay-'));
  writeFileSync(join(dir, 'test.json'), corpusJson(CASES));
  writeFileSync(join(dir, 'nba_schema.json'), SCHEMA);
  writeFileSync(join(dir, 'real-nba.json'), readingJson(CASES));
  return dir;
}

const CASES: readonly CaseSpec[] = [
  {
    qid: 'a',
    question: 'Which team is larger?',
    gold: 'MATCH (n:Team) RETURN n.name ORDER BY n.size DESC LIMIT 1',
    answer: [['X']],
    outcome: 'passed',
    statement: TOP_K,
  },
  {
    qid: 'b',
    question: 'What are the names of characters?',
    gold: 'MATCH (n:Character) WITH DISTINCT n RETURN n.name',
    answer: [['Bob']],
    outcome: 'failed',
    statement: 'MATCH (c:Character) RETURN DISTINCT c.name',
  },
  {
    qid: 'c',
    question: 'What are the names of characters?',
    gold: 'MATCH (n:Character) WITH DISTINCT n RETURN n.name',
    answer: [['Bob']],
    outcome: 'passed',
    statement: 'MATCH (d:Character) RETURN DISTINCT d.name',
  },
  {
    qid: 'd',
    question: 'What are the names?',
    gold: 'MATCH (n:Character) RETURN n.name',
    answer: [['Bob']],
    outcome: 'failed',
    statement: 'MATCH (z:Character) RETURN z.name',
  },
  {
    qid: 'e',
    question: 'What are the names?',
    gold: 'MATCH (n:Character) RETURN n.name',
    answer: [['Bob']],
    outcome: 'passed',
  },
  {
    qid: 'f',
    question: 'What are the names of characters?',
    gold: 'MATCH (n:Character) WITH DISTINCT n RETURN n.name',
    answer: [['Bob']],
    outcome: 'failed',
    statement: 'MATCH (e:Character) RETURN DISTINCT e.name',
  },
];

describe('parseRecordedReading — a shard is read or refused by name', () => {
  it('reads a shard with optional coordinates', () => {
    const parsed = parseRecordedReading(readingJson(CASES), 'shard');
    expect(parsed.arm).toBe('test-arm');
    expect(parsed.model).toBe('model-x');
    expect(parsed.samples).toBe(3);
    expect(parsed.details).toHaveLength(CASES.length);
    const minimal = parseRecordedReading('{"arm":"x","details":[{"qid":"q","outcome":"passed"}]}', 'minimal');
    expect(minimal).toEqual({ arm: 'x', details: [{ qid: 'q', outcome: 'passed' }] });
  });

  it('refuses malformed shards with a message naming the label', () => {
    expect(() => parseRecordedReading('not json', 'bad')).toThrow('bad: not JSON');
    expect(() => parseRecordedReading('[]', 'arr')).toThrow('arr: expected an object');
    expect(() => parseRecordedReading('{"arm":"x"}', 'nodetails')).toThrow('nodetails: details must be a list');
    expect(() => parseRecordedReading('{"arm":"","details":[]}', 'noarm')).toThrow('noarm: arm must be a non-empty string');
    expect(() => parseRecordedReading('{"arm":"x","details":[{"qid":1,"outcome":"passed"}]}', 'badqid'))
      .toThrow('badqid: details[0] needs a string qid and outcome');
    expect(() => parseRecordedReading('{"arm":"x","details":[{"qid":"q","outcome":"passed","statement":5}]}', 'badstmt'))
      .toThrow('badstmt: details[0].statement must be a string');
  });
});

describe('mcnemarExact — the pre-registered paired test', () => {
  it('is one when there are no discordant pairs and exact for small counts', () => {
    expect(mcnemarExact(0, 0)).toBe(1);
    expect(mcnemarExact(1, 0)).toBe(1);
    expect(mcnemarExact(5, 0)).toBeCloseTo(0.0625, 12);
    expect(mcnemarExact(10, 0)).toBeCloseTo(2 / 1024, 12);
    expect(mcnemarExact(3, 3)).toBe(1);
  });
});

describe('replayClauseNormaliser — a paired reading over one shard', () => {
  it('counts gained and lost questions and reports per-rule tallies', async () => {
    const dir = fixture();
    const seen: string[] = [];
    const responses = new Map<string, EngineRows | Error>([
      [TOP_K, rowsOf([['X']])],
      [TOP_K_SQL, rowsOf([['X']])],
      ['MATCH (c:Character) RETURN DISTINCT c.name', rowsOf([['wrong']])],
      ['MATCH (c:Character) WITH DISTINCT c RETURN c.name', rowsOf([['Bob']])],
      ['MATCH (d:Character) RETURN DISTINCT d.name', rowsOf([['Bob']])],
      ['MATCH (d:Character) WITH DISTINCT d RETURN d.name', rowsOf([['wrong']])],
      ['MATCH (e:Character) RETURN DISTINCT e.name', new Error('refused')],
      ['MATCH (e:Character) WITH DISTINCT e RETURN e.name', new Error('store refused\nsecond line')],
    ]);
    const run = async (statement: string): Promise<EngineRows> => {
      seen.push(statement);
      const result = responses.get(statement);
      if (result === undefined) throw new Error(`unexpected statement: ${statement}`);
      if (result instanceof Error) throw result;
      return result;
    };
    const reading = await replayClauseNormaliser({
      graph: 'nba',
      corpus: join(dir, 'test.json'),
      schema: join(dir, 'nba_schema.json'),
      reading: join(dir, 'real-nba.json'),
      run,
    });
    expect(reading.questions).toBe(6);
    expect(reading.withStatement).toBe(5);
    expect(reading.missingStatement).toEqual(['e']);
    expect(reading.changed).toBe(4);
    expect(reading.before).toEqual({ passed: 3, total: 6 });
    expect(reading.after).toEqual({ passed: 3, total: 6 });
    expect(reading.gained).toEqual(['b']);
    expect(reading.lost).toEqual(['c']);
    expect(reading.net).toBe(0);
    expect(reading.verdict).toBe('below-bar');
    expect(reading.pass).toBe(false);
    expect(reading.rules['distinct-grain-lift']).toEqual({ rewrote: 3, gained: 1, lost: 1 });
    expect(reading.rules['top-k-case-compare']).toEqual({ rewrote: 1, gained: 0, lost: 0 });
    expect(reading.baselineRecheck).toEqual({ checked: 4, agreed: 4, disagreed: [] });
    const failed = reading.cases.find((one) => one.qid === 'f');
    expect(failed?.error).toBe('store refused');
    expect(failed?.after).toBe(false);
    // The unchanged statement is never sent to the store.
    expect(seen.some((one) => one.includes('MATCH (z:Character)'))).toBe(false);
  });

  it('reports a baseline that the store does not reproduce and continues', async () => {
    const dir = fixture();
    const run = async (statement: string): Promise<EngineRows> => {
      if (statement === 'MATCH (d:Character) RETURN DISTINCT d.name') throw new Error('boom');
      if (statement === 'MATCH (d:Character) WITH DISTINCT d RETURN d.name') return rowsOf([['Bob']]);
      if (statement === TOP_K) return rowsOf([['wrong']]);
      return rowsOf([['X']]);
    };
    const reading = await replayClauseNormaliser({
      graph: 'nba',
      corpus: join(dir, 'test.json'),
      schema: join(dir, 'nba_schema.json'),
      reading: join(dir, 'real-nba.json'),
      run,
    });
    expect(reading.baselineRecheck.disagreed).toContain('c');
    expect(reading.baselineRecheck.disagreed).toContain('a');
    expect(reading.lost).toEqual([]);
  });

  it('records a non-Error rejection as its string form', async () => {
    const dir = fixture();
    writeFileSync(join(dir, 'real-nba.json'), JSON.stringify({
      arm: 'test-arm',
      details: [{ qid: 'd', outcome: 'failed', statement: "MATCH (n:Character) WHERE n.tags = 'x' RETURN n.name" }],
    }));
    const reading = await replayClauseNormaliser({
      graph: 'nba',
      corpus: join(dir, 'test.json'),
      schema: join(dir, 'nba_schema.json'),
      reading: join(dir, 'real-nba.json'),
      run: async () => { throw 'plain string'; },
    });
    const changed = reading.cases[0];
    expect(changed?.error).toBe('plain string');
    expect(changed?.changed).toBe(true);
  });

  it('reaches the below-significance verdict on a positive net with many discordant pairs', async () => {
    const dir = fixture();
    const cases: CaseSpec[] = [];
    for (let index = 0; index < 176; index += 1) {
      cases.push({
        qid: `q${String(index)}`,
        question: 'What are the names of characters?',
        gold: `MATCH (n${String(index)}:Character) WITH DISTINCT n${String(index)} RETURN n${String(index)}.name`,
        answer: [[`v${String(index)}`]],
        outcome: index < 100 ? 'failed' : 'passed',
        statement: `MATCH (n${String(index)}:Character) RETURN DISTINCT n${String(index)}.name`,
      });
    }
    writeFileSync(join(dir, 'test.json'), corpusJson(cases));
    writeFileSync(join(dir, 'real-nba.json'), readingJson(cases));
    const run = async (statement: string): Promise<EngineRows> => {
      const id = /n(\d+):Character/.exec(statement)?.[1] ?? '';
      const index = Number(id);
      const rewritten = statement.includes('WITH DISTINCT');
      const answerRight = rewritten ? index < 100 : index >= 100;
      return rowsOf([[answerRight ? `v${String(index)}` : `wrong${String(index)}`]]);
    };
    const reading = await replayClauseNormaliser({
      graph: 'nba',
      corpus: join(dir, 'test.json'),
      schema: join(dir, 'nba_schema.json'),
      reading: join(dir, 'real-nba.json'),
      run,
    });
    expect(reading.changed).toBe(176);
    expect(reading.net).toBe(24);
    expect(reading.gained).toHaveLength(100);
    expect(reading.lost).toHaveLength(76);
    expect(reading.pValue).toBeGreaterThan(0.05);
    expect(reading.pass).toBe(false);
    expect(reading.verdict).toBe('below-significance');
  });

  it('refuses a corpus that holds no questions for the graph', async () => {
    const dir = fixture();
    writeFileSync(join(dir, 'test.json'), corpusJson([
      { ...CASES[0]!, qid: 'only' },
    ]).replace('"nba"', '"movie"'));
    await expect(replayClauseNormaliser({
      graph: 'nba',
      corpus: join(dir, 'test.json'),
      schema: join(dir, 'nba_schema.json'),
      reading: join(dir, 'real-nba.json'),
      run: async () => rowsOf([]),
    })).rejects.toThrow('corpus holds no questions for graph nba');
  });

  it('ignores a shard detail whose question is not in the corpus', async () => {
    const dir = fixture();
    writeFileSync(join(dir, 'real-nba.json'), JSON.stringify({
      arm: 'test-arm',
      details: [
        { qid: 'ghost', outcome: 'passed', statement: 'MATCH (g:G) RETURN g.name' },
        { qid: 'd', outcome: 'failed', statement: 'MATCH (z:Character) RETURN z.name' },
      ],
    }));
    const reading = await replayClauseNormaliser({
      graph: 'nba',
      corpus: join(dir, 'test.json'),
      schema: join(dir, 'nba_schema.json'),
      reading: join(dir, 'real-nba.json'),
      run: async () => rowsOf([]),
    });
    expect(reading.questions).toBe(1);
    expect(reading.cases[0]?.qid).toBe('d');
  });
});

describe('mergeReplayReadings — seven shards become one overall count', () => {
  it('merges distinct graphs and refuses an empty or duplicated set', () => {
    const base = (graph: string, over: Partial<ReplayReading> = {}): ReplayReading => ({
      graph,
      arm: 'a',
      questions: 10,
      withStatement: 10,
      missingStatement: [],
      changed: 1,
      before: { passed: 5, total: 10 },
      after: { passed: 5, total: 10 },
      gained: [],
      lost: [],
      net: 0,
      pValue: 1,
      barNetWins: 24,
      pass: false,
      verdict: 'below-bar',
      rules: {},
      baselineRecheck: { checked: 1, agreed: 1, disagreed: [] },
      cases: [],
      ...over,
    });
    expect(() => mergeReplayReadings([])).toThrow('merge needs at least one graph reading');
    const one = base('nba', { gained: Array.from({ length: 30 }, (_, i) => `g${String(i)}`), after: { passed: 35, total: 10 }, net: 30 });
    const merged = mergeReplayReadings([
      base('movie'),
      one,
    ]);
    expect(merged.graphs).toEqual(['movie', 'nba']);
    expect(merged.questions).toBe(20);
    expect(merged.gained).toBe(30);
    expect(merged.lost).toBe(0);
    expect(merged.net).toBe(30);
    expect(merged.pass).toBe(true);
    expect(merged.verdict).toBe('pass');
    expect(merged.perGraph['nba']).toEqual({ before: 5, after: 35, net: 30 });
    expect(() => mergeReplayReadings([base('nba', {}), base('nba', {})])).toThrow('two readings for the same graph');
  });
});

describe('parseArgs and main — the CLI contract', () => {
  it('parses a graph dispatch and refuses bad flags or graph names', () => {
    expect(parseArgs(['--graph', 'nba', '--out', 'out.json'])).toEqual({
      kind: 'graph',
      graph: 'nba',
      cacheDir: expect.stringContaining('eval/.cache/cypherbench'),
      out: 'out.json',
    });
    expect(parseArgs(['--graph', 'movie', '--cache', '/tmp/c', '--out', 'o.json'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      cacheDir: '/tmp/c',
      out: 'o.json',
    });
    expect(() => parseArgs(['--out', 'o.json'])).toThrow('--graph must be one of');
    expect(() => parseArgs(['--graph', 'nba'])).toThrow('--out <path> is required');
    expect(() => parseArgs(['--bogus', 'x', '--out', 'o.json'])).toThrow("bad argument '--bogus'");
    expect(() => parseArgs(['--merge', ',', '--out', 'o.json'])).toThrow('--merge needs at least one path');
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'o.json'])).toMatchObject({
      kind: 'merge',
      mergeInputs: ['a.json', 'b.json'],
    });
    // The in-process store is selected by `--kg`, so the parser has to let the flag through instead
    // of refusing it as unknown: an offline replay would otherwise be impossible to start.
    expect(parseArgs(['--graph', 'nba', '--out', 'o.json', '--kg', '/tmp/nba.json'])).toEqual({
      kind: 'graph',
      graph: 'nba',
      cacheDir: expect.stringContaining('eval/.cache/cypherbench'),
      out: 'o.json',
    });
    expect(() => parseArgs(['--graph', 'nba', '--out', 'o.json', '--kg'])).toThrow("bad argument '--kg'");
  });

  it('merges reading files through main and logs the verdict', async () => {
    const dir = fixture();
    const out = join(dir, 'nested', 'merged.json');
    const log: string[] = [];
    const write = (name: string, graph: string): string => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify({
        graph,
        arm: 'a',
        questions: 1,
        withStatement: 1,
        missingStatement: [],
        changed: 0,
        before: { passed: 0, total: 1 },
        after: { passed: 0, total: 1 },
        gained: [],
        lost: [],
        net: 0,
        pValue: 1,
        barNetWins: 24,
        pass: false,
        verdict: 'below-bar',
        rules: {},
        baselineRecheck: { checked: 0, agreed: 0, disagreed: [] },
        cases: [],
      }));
      return path;
    };
    const code = await main(
      ['--merge', `${write('one.json', 'nba')},${write('two.json', 'movie')}`, '--out', out],
      {},
      (line) => log.push(line),
    );
    expect(code).toBe(0);
    expect(log[0]).toContain('clause-replay merge:');
  });

  it('returns 2 when no store is configured and logs through the default sink', async () => {
    const dir = fixture();
    const code = await main(['--graph', 'nba', '--cache', dir, '--out', join(dir, 'out.json')], {});
    expect(code).toBe(2);
  });

  it('runs a graph replay through an injected store and closes it', async () => {
    const dir = fixture();
    let closed = false;
    const log: string[] = [];
    const code = await main(
      ['--graph', 'nba', '--cache', dir, '--out', join(dir, 'out.json')],
      {},
      (line) => log.push(line),
      {
        openStore: async () => ({
          run: async (statement: string) => {
            if (statement === TOP_K) return rowsOf([['X']]);
            if (statement === TOP_K_SQL) return rowsOf([['X']]);
            return rowsOf([['wrong']]);
          },
          close: async () => { closed = true; },
        }),
      },
    );
    expect(code).toBe(0);
    expect(closed).toBe(true);
    expect(log[0]).toContain('clause-replay nba: 6 questions');
  });
});
