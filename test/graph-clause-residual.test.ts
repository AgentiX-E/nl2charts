/**
 * The post-promotion CypherBench residual census: seven frozen shards + seven replay readings are
 * joined into the 331-question residual and priced through the same zero-call ceilings.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CLOSED_LEVER_OF,
  DEFAULT_CACHE,
  RESIDUAL_GRAPHS,
  analysePostClause,
  formatCandidate,
  main,
  openVerdictOf,
  parseArgs,
  postShardOf,
  recordedDetailsOf,
} from '../eval/graph/clause-residual.js';
import type { ReplayReading } from '../eval/graph/clause-replay.js';
import type { ResidualCandidate } from '../eval/graph/clause-residual.js';
import { BAR_NET_WINS } from '../eval/graph/residual-ceiling.js';
import { parseCypherBench } from '../eval/graph/cypherbench.js';

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'clause-residual-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  // Keep the sandbox clean after the suite.
  void dirs;
});

const SCHEMA_TEXT = JSON.stringify({
  name: 'company',
  entities: [
    { label: 'Company', properties: { name: 'str' } },
    { label: 'Person', properties: { name: 'str' } },
  ],
  relations: [{ label: 'hasBoardMember', subj_label: 'Company', obj_label: 'Person', properties: {} }],
});

const FLAT_TEXT = JSON.stringify({ name: 'flat', entities: [{ label: 'Movie', properties: {} }], relations: [] });

function replayOf(graph: string, cases: ReplayReading['cases'], before: number, after: number): ReplayReading {
  return {
    graph,
    arm: 'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
    questions: cases.length,
    withStatement: cases.length,
    missingStatement: [],
    changed: cases.filter((one) => one.changed).length,
    before: { passed: before, total: cases.length },
    after: { passed: after, total: cases.length },
    gained: cases.filter((one) => !one.before && one.after).map((one) => one.qid),
    lost: cases.filter((one) => one.before && !one.after).map((one) => one.qid),
    net: after - before,
    pValue: 1,
    barNetWins: BAR_NET_WINS,
    pass: false,
    verdict: 'below-bar',
    rules: {},
    baselineRecheck: { checked: 0, agreed: 0, disagreed: [] },
    cases,
  };
}

function writeFixture(): { readonly dir: string; readonly replays: readonly ReplayReading[]; readonly out: string } {
  const dir = scratch();
  const cases = [
    { graph: 'company', qid: 'q1', nl_question: 'Which company?', gold_cypher: 'MATCH (c:Company) RETURN c.name', answer_json: '[]' },
    { graph: 'company', qid: 'q2', nl_question: 'Which companies have board members?', gold_cypher: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) WITH DISTINCT c RETURN c.name', answer_json: '[]' },
    { graph: 'company', qid: 'q3', nl_question: 'Which company named Acme?', gold_cypher: "MATCH (c:Company {name: 'Acme'}) RETURN c.name", answer_json: '[]' },
    { graph: 'company', qid: 'q4', nl_question: 'Which company named Acme?', gold_cypher: "MATCH (c:Company {name: 'Acme'}) RETURN c.name", answer_json: '[]' },
    { graph: 'company', qid: 'q5', nl_question: 'Which company?', gold_cypher: 'MATCH (c:Company) RETURN c.name', answer_json: '[]' },
    ...RESIDUAL_GRAPHS.filter((graph) => graph !== 'company').map((graph, index) => ({
      graph, qid: `flat-${String(index)}`, nl_question: 'Which movie?', gold_cypher: 'MATCH (m:Movie) RETURN m.title', answer_json: '[]',
    })),
  ];
  writeFileSync(join(dir, 'test.json'), JSON.stringify(cases));
  for (const graph of RESIDUAL_GRAPHS) {
    writeFileSync(join(dir, `${graph}_schema.json`), graph === 'company' ? SCHEMA_TEXT : FLAT_TEXT);
  }
  const companyDetails = [
    { qid: 'q1', outcome: 'passed', statement: 'MATCH (c:Company) RETURN c.name' },
    { qid: 'q2', outcome: 'failed', query: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name' },
    { qid: 'q3', outcome: 'failed', statement: "MATCH (c:Company {name: 'Initech'}) RETURN c.name" },
    { qid: 'q4', outcome: 'passed', statement: "MATCH (c:Company {name: 'Acme'}) RETURN c.name" },
    { qid: 'q5', outcome: 'failed' },
  ];
  const companyReplay = replayOf('company', [
    { qid: 'q1', before: true, after: true, changed: false, rules: [] },
    { qid: 'q2', before: false, after: true, changed: true, rules: ['distinct-grain-lift'] },
    { qid: 'q3', before: false, after: false, changed: true, rules: ['list-membership-in'] },
    { qid: 'q4', before: true, after: false, changed: true, rules: ['optional-match-guard'] },
    { qid: 'q5', before: false, after: false, changed: false, rules: [] },
  ], 2, 2);
  const replays: ReplayReading[] = [companyReplay];
  writeFileSync(join(dir, 'real-company.json'), JSON.stringify({ graph: 'company', details: companyDetails }));
  for (const graph of RESIDUAL_GRAPHS) {
    if (graph === 'company') continue;
    const qid = `flat-${String(RESIDUAL_GRAPHS.filter((one) => one !== 'company').indexOf(graph))}`;
    writeFileSync(join(dir, `real-${graph}.json`), JSON.stringify({
      graph,
      details: [{ qid, outcome: 'passed', statement: 'MATCH (m:Movie) RETURN m.title' }],
    }));
    replays.push(replayOf(graph, [{ qid, before: true, after: true, changed: false, rules: [] }], 1, 1));
  }
  return { dir, replays, out: join(dir, 'out', 'residual.json') };
}

describe('recordedDetailsOf and postShardOf', () => {
  it('reads query or statement and refuses malformed shards', () => {
    const details = recordedDetailsOf(JSON.stringify({
      details: [
        { qid: 'a', outcome: 'passed', statement: 'MATCH (n) RETURN n' },
        { qid: 'b', outcome: 'failed', query: 'MATCH (n) RETURN 1' },
        { qid: 'c', outcome: 'failed' },
      ],
    }), 'shard');
    expect(details).toEqual([
      { qid: 'a', outcome: 'passed', statement: 'MATCH (n) RETURN n' },
      { qid: 'b', outcome: 'failed', statement: 'MATCH (n) RETURN 1' },
      { qid: 'c', outcome: 'failed' },
    ]);
    expect(() => recordedDetailsOf('nope', 'shard')).toThrow(/not JSON/);
    expect(() => recordedDetailsOf('[]', 'shard')).toThrow(/expected an object/);
    expect(() => recordedDetailsOf('{}', 'shard')).toThrow(/details must be a list/);
    expect(() => recordedDetailsOf('{"details":[null]}', 'shard')).toThrow(/needs a string qid and outcome/);
    expect(() => recordedDetailsOf('{"details":[{"qid":"a","outcome":"failed","query":1}]}', 'shard')).toThrow(/statement must be a string/);
  });

  it('rebuilds the post-normaliser shard and refuses mismatched inputs', () => {
    const { dir, replays } = writeFixture();
    const corpus = parseCypherBench(readFileSync(join(dir, 'test.json'), 'utf8'));
    const recorded = recordedDetailsOf(readFileSync(join(dir, 'real-company.json'), 'utf8'), 'company');
    const post = postShardOf('company', recorded, replays[0] as ReplayReading, corpus, SCHEMA_TEXT);
    expect(post.map((one) => [one.qid, one.outcome])).toEqual([
      ['q1', 'passed'], ['q2', 'passed'], ['q3', 'failed'], ['q4', 'failed'], ['q5', 'failed'],
    ]);
    expect(post[2]?.query).toBe("MATCH (c:Company {name: 'Initech'}) RETURN c.name");
    expect(post[4]?.query).toBeUndefined();
    const wrongGraph = { ...(replays[0] as ReplayReading), graph: 'nba' };
    expect(() => postShardOf('company', recorded, wrongGraph, corpus, SCHEMA_TEXT)).toThrow(/cannot stand in/);
    const short = { ...(replays[0] as ReplayReading), cases: (replays[0] as ReplayReading).cases.slice(0, 2) };
    expect(() => postShardOf('company', recorded, short, corpus, SCHEMA_TEXT)).toThrow(/replay has 2 cases/);
    const missingCase = { ...(replays[0] as ReplayReading), cases: [{ qid: 'ghost', before: false, after: false, changed: false, rules: [] }] };
    const sameLength = recorded.slice(0, 1).map(() => ({ qid: 'ghost', outcome: 'failed' }));
    expect(() => postShardOf('company', sameLength, missingCase, corpus, SCHEMA_TEXT)).toThrow(/holds no question ghost/);
  });
});

describe('analysePostClause', () => {
  it('joins the fixture into the post-promotion census and refuses incomplete replays', () => {
    const { dir, replays } = writeFixture();
    const report = analysePostClause({ cacheDir: dir, replays });
    expect(report.questions).toBe(11);
    expect(report.before).toBe(8);
    expect(report.after).toBe(8);
    expect(report.failures).toBe(3);
    expect(report.kinds).toEqual({
      'no-statement': 1,
      constant: 1,
      case: 0,
      'edge-property': 0,
      distinct: 0,
      structure: 1,
    });
    expect(report.candidates.map((one) => one.id)).toEqual([
      'case-recasing', 'distinct-add', 'edge-property-constraint', 'statement-recovery', 'question-conditioned-path-block',
    ]);
    expect(report.candidates.every((one) => one.clearsBar && one.bar === BAR_NET_WINS)).toBe(false);
    expect(report.verdict.action).toBe('no-preregistration');
    expect(() => analysePostClause({ cacheDir: dir, replays: replays.slice(1) })).toThrow(/missing replay reading for graph company/);
    expect(() => analysePostClause({ cacheDir: dir, replays: [...replays, replays[0] as ReplayReading] })).toThrow(/two replay readings/);
  });

  it('refuses a cache with no corpus at all', () => {
    const { replays } = writeFixture();
    const empty = scratch();
    expect(() => analysePostClause({ cacheDir: empty, replays })).toThrow();
  });
});

describe('openVerdictOf', () => {
  const base: Omit<ResidualCandidate, 'id' | 'ceiling' | 'clearsBar'> = {
    mechanism: 'm', bar: BAR_NET_WINS, detail: {}, note: 'n',
  };
  it('keeps closed levers out of pre-registration and handles ties', () => {
    expect(CLOSED_LEVER_OF['question-conditioned-path-block']).toBe('two-hop-path-block');
    const below = openVerdictOf([{ ...base, id: 'a', ceiling: 1, clearsBar: false }]);
    expect(below.action).toBe('no-preregistration');
    expect(below.reason).toMatch(/No open candidate/);
    const closed = openVerdictOf([
      { ...base, id: 'statement-recovery', ceiling: 24, clearsBar: true, closedLever: 'error-rewrite' },
    ]);
    expect(closed.action).toBe('no-preregistration');
    expect(closed.reason).toMatch(/Only closed levers/);
    const one = openVerdictOf([
      { ...base, id: 'a', ceiling: 24, clearsBar: true },
      { ...base, id: 'b', ceiling: 3, clearsBar: false },
    ]);
    expect(one.action).toBe('preregister');
    expect(one.candidate).toBe('a');
    const two = openVerdictOf([
      { ...base, id: 'a', ceiling: 30, clearsBar: true },
      { ...base, id: 'b', ceiling: 25, clearsBar: true },
    ]);
    expect(two.action).toBe('no-preregistration');
    expect(two.reason).toMatch(/More than one open candidate/);
    expect(formatCandidate({ ...base, id: 'a', ceiling: 24, clearsBar: true })).toContain('(clears)');
    expect(formatCandidate({ ...base, id: 'a', ceiling: 1, clearsBar: false, closedLever: 'error-rewrite' })).toContain('[closed: error-rewrite]');
  });
});

describe('the CLI', () => {
  it('parses flags and refuses bad invocations', () => {
    expect(parseArgs(['--replay', '/a.json,/b.json', '--cache', '/c', '--out', '/o']))
      .toEqual({ cacheDir: '/c', replay: ['/a.json', '/b.json'], out: '/o' });
    expect(parseArgs(['--replay', '/a.json', '--out', '/o'])).toEqual({ cacheDir: DEFAULT_CACHE, replay: ['/a.json'], out: '/o' });
    expect(() => parseArgs(['--replay', '/a.json'])).toThrow(/--out/);
    expect(() => parseArgs(['--out', '/o'])).toThrow(/--replay/);
    expect(() => parseArgs(['--replay', '', '--out', '/o'])).toThrow(/at least one path/);
    expect(() => parseArgs(['--nope', 'x'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--out'])).toThrow(/bad argument/);
  });

  it('writes the report and prints the census and verdict', () => {
    const { dir, replays, out } = writeFixture();
    const paths = replays.map((replay, index) => {
      const path = join(dir, `replay-${String(index)}.json`);
      writeFileSync(path, JSON.stringify(replay));
      return path;
    });
    const lines: string[] = [];
    const code = main(['--cache', dir, '--replay', paths.join(','), '--out', out], (line) => { lines.push(line); });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { failures: number; verdict: { action: string } };
    expect(written.failures).toBe(3);
    expect(written.verdict.action).toBe('no-preregistration');
    expect(lines.some((line) => line.includes('clause-residual: 3 failures of 11 (8 -> 8)'))).toBe(true);
    expect(lines.some((line) => line.startsWith('kinds: no-statement 1'))).toBe(true);
    expect(lines.some((line) => line.includes('[closed: error-rewrite]'))).toBe(true);
    expect(lines.some((line) => line.startsWith('verdict: no-preregistration'))).toBe(true);
  });

  it('prints to the console when no logger is injected', () => {
    const { dir, replays, out } = writeFixture();
    const paths = replays.map((replay, index) => {
      const file = join(dir, `r-${String(index)}.json`);
      writeFileSync(file, JSON.stringify(replay));
      return file;
    });
    expect(main(['--cache', dir, '--replay', paths.join(','), '--out', out])).toBe(0);
  });
});
