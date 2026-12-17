import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  HEADROOM_GRAPHS,
  aggregationsOf,
  analyseClauseHeadroom,
  classesOf,
  formatClass,
  hasForwardArrow,
  hasOrderOrLimit,
  hasReverseArrow,
  hasUnionOrCall,
  hasVariableLength,
  hasWith,
  headroomVerdictOf,
  main,
  parseArgs,
  structureStatementsOf,
} from '../eval/graph/clause-headroom.js';
import type { HeadroomClass, StructureStatement } from '../eval/graph/clause-headroom.js';
import { parseCypherBench } from '../eval/graph/cypherbench.js';
import { parseShardDetails } from '../eval/graph/residual-ceiling.js';
import { recordedDetailsOf } from '../eval/graph/clause-residual.js';

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'clause-headroom-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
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

function writeFixture(): { readonly dir: string; readonly out: string } {
  const dir = scratch();
  const cases = [
    {
      graph: 'company', qid: 'q-order', nl_question: 'Which companies have board members?',
      gold_cypher: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name', answer_json: '[]',
    },
    {
      graph: 'company', qid: 'q-agg', nl_question: 'What is the total?',
      gold_cypher: 'MATCH (c:Company) RETURN count(c.name)', answer_json: '[]',
    },
    {
      graph: 'company', qid: 'q-union', nl_question: 'List all?',
      gold_cypher: 'CALL { MATCH (c:Company) RETURN c } RETURN count(c)', answer_json: '[]',
    },
    {
      graph: 'company', qid: 'q-var', nl_question: 'Which companies have board members?',
      gold_cypher: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name', answer_json: '[]',
    },
    {
      graph: 'company', qid: 'q-with', nl_question: 'How many board members per company?',
      gold_cypher: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) WITH c, count(p) AS n RETURN c.name, n', answer_json: '[]',
    },
    {
      graph: 'company', qid: 'q-dir', nl_question: 'Which companies have board members?',
      gold_cypher: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name', answer_json: '[]',
    },
    { graph: 'company', qid: 'q-pass', nl_question: 'Which company?', gold_cypher: 'MATCH (c:Company) RETURN c.name', answer_json: '[]' },
    { graph: 'company', qid: 'q-none', nl_question: 'Which company?', gold_cypher: 'MATCH (c:Company) RETURN c.name', answer_json: '[]' },
    {
      graph: 'company', qid: 'q-distinct', nl_question: 'Which companies?',
      gold_cypher: 'MATCH (c:Company) WITH DISTINCT c RETURN c.name', answer_json: '[]',
    },
    ...HEADROOM_GRAPHS.filter((graph) => graph !== 'company').map((graph, index) => ({
      graph, qid: `flat-${String(index)}`, nl_question: 'Which movie?', gold_cypher: 'MATCH (m:Movie) RETURN m.title', answer_json: '[]',
    })),
  ];
  writeFileSync(join(dir, 'test.json'), JSON.stringify(cases));
  for (const graph of HEADROOM_GRAPHS) {
    writeFileSync(join(dir, `${graph}_schema.json`), graph === 'company' ? SCHEMA_TEXT : FLAT_TEXT);
  }
  const details = [
    { qid: 'q-order', outcome: 'failed', statement: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name ORDER BY c.name' },
    { qid: 'q-agg', outcome: 'failed', statement: 'MATCH (c:Company) RETURN sum(c.name)' },
    { qid: 'q-union', outcome: 'failed', statement: 'MATCH (c:Company) RETURN count(c)' },
    { qid: 'q-var', outcome: 'failed', statement: 'MATCH (c:Company)-[:hasBoardMember*0..2]->(p:Person) RETURN c.name' },
    { qid: 'q-with', outcome: 'failed', statement: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name, count(p)' },
    { qid: 'q-dir', outcome: 'failed', statement: 'MATCH (c:Company)<-[:hasBoardMember]-(p:Person) RETURN c.name' },
    { qid: 'q-pass', outcome: 'passed', query: 'MATCH (c:Company) RETURN c.name' },
    { qid: 'q-none', outcome: 'failed' },
    { qid: 'q-distinct', outcome: 'failed', query: 'MATCH (c:Company) RETURN c.name' },
  ];
  writeFileSync(join(dir, 'real-company.json'), JSON.stringify({ graph: 'company', details }));
  for (const graph of HEADROOM_GRAPHS) {
    if (graph === 'company') continue;
    const qid = `flat-${String(HEADROOM_GRAPHS.filter((one) => one !== 'company').indexOf(graph))}`;
    writeFileSync(join(dir, `real-${graph}.json`), JSON.stringify({
      graph,
      details: [{ qid, outcome: 'passed', statement: 'MATCH (m:Movie) RETURN m.title' }],
    }));
  }
  return { dir, out: join(dir, 'out', 'headroom.json') };
}

describe('structural feature helpers', () => {
  it('detects order, aggregates, union/call, variable length, with and arrows', () => {
    expect(hasOrderOrLimit('RETURN x ORDER BY x')).toBe(true);
    expect(hasOrderOrLimit('RETURN x LIMIT 3')).toBe(true);
    expect(hasOrderOrLimit('RETURN x')).toBe(false);
    expect(aggregationsOf('RETURN count(x), SUM(y), collect(z)')).toEqual(['collect', 'count', 'sum']);
    expect(aggregationsOf('RETURN x')).toEqual([]);
    expect(hasUnionOrCall('CALL { MATCH (n) RETURN n } RETURN n')).toBe(true);
    expect(hasUnionOrCall('MATCH (n) RETURN n UNION MATCH (m) RETURN m')).toBe(true);
    expect(hasUnionOrCall('MATCH (n) RETURN n')).toBe(false);
    expect(hasVariableLength('MATCH (a)-[:r*0..2]->(b) RETURN a')).toBe(true);
    expect(hasVariableLength('MATCH (a)-[:r]->(b) RETURN a')).toBe(false);
    expect(hasWith('WITH c RETURN c')).toBe(true);
    expect(hasWith('RETURN c')).toBe(false);
    expect(hasReverseArrow('MATCH (a)<-[r]-(b) RETURN a')).toBe(true);
    expect(hasReverseArrow('MATCH (a)-[r]->(b) RETURN a')).toBe(false);
    expect(hasForwardArrow('MATCH (a)-[r]->(b) RETURN a')).toBe(true);
    expect(hasForwardArrow('MATCH (a)<-[r]-(b) RETURN a')).toBe(false);
  });
});

describe('structureStatementsOf — post-normaliser structure extraction', () => {
  it('keeps failed post-normaliser structure statements and refuses unknown qids', () => {
    const { dir } = writeFixture();
    const corpus = parseCypherBench(readFileSync(join(dir, 'test.json'), 'utf8'));
    const recorded = recordedDetailsOf(readFileSync(join(dir, 'real-company.json'), 'utf8'), 'company');
    const details = recorded.map((one) => ({ qid: one.qid, outcome: one.outcome, ...(one.statement === undefined ? {} : { query: one.statement }) }));
    const records = structureStatementsOf('company', details, corpus, SCHEMA_TEXT);
    expect(records.map((one) => one.qid)).toEqual([
      'q-order', 'q-agg', 'q-union', 'q-var', 'q-with', 'q-dir',
    ]);
    const unknown = parseShardDetails(JSON.stringify({ details: [{ qid: 'ghost', outcome: 'failed', query: 'MATCH (n) RETURN n' }] }), 'x');
    expect(() => structureStatementsOf('company', unknown, corpus, SCHEMA_TEXT)).toThrow('holds no question ghost');
  });
});

describe('classesOf — pricing structural classes', () => {
  const records: readonly StructureStatement[] = [
    { graph: 'g', qid: 'a', question: 'q', statement: 'MATCH (n) RETURN x ORDER BY x', gold: 'MATCH (n) RETURN x' },
    { graph: 'g', qid: 'b', question: 'q', statement: 'MATCH (n) RETURN sum(x)', gold: 'MATCH (n) RETURN count(x)' },
    { graph: 'g', qid: 'c', question: 'q', statement: 'MATCH (n) RETURN x', gold: 'CALL { MATCH (m) RETURN m } RETURN count(m)' },
    { graph: 'g', qid: 'd', question: 'q', statement: 'MATCH (a)-[:r*1..2]->(b) RETURN a', gold: 'MATCH (a)-[:r]->(b) RETURN a' },
    { graph: 'g', qid: 'e', question: 'q', statement: 'MATCH (a)-[:r]->(b) RETURN a, count(b)', gold: 'MATCH (a)-[:r]->(b) WITH a, count(b) AS n RETURN a, n' },
    { graph: 'g', qid: 'f', question: 'q', statement: 'MATCH (a)<-[:r]-(b) RETURN a', gold: 'MATCH (a)-[:r]->(b) RETURN a' },
    { graph: 'g', qid: 'g', question: 'q', statement: 'MATCH (n) RETURN x', gold: 'MATCH (n) RETURN x' },
  ];
  it('counts each class and marks only the closed-form ones', () => {
    const classes = classesOf(records);
    const byId = Object.fromEntries(classes.map((one) => [one.id, one]));
    expect(byId['order-limit-trim']!.ceiling).toBe(1);
    expect(byId['aggregate-rewrite']!.ceiling).toBe(1);
    expect(byId['union-call-rewrite']!.ceiling).toBe(1);
    expect(byId['union-call-rewrite']!.closedForm).toBe(false);
    expect(byId['variable-length-guard']!.ceiling).toBe(1);
    expect(byId['with-grouping']!.ceiling).toBe(1);
    expect(byId['with-grouping']!.closedForm).toBe(false);
    expect(byId['direction-normalise']!.ceiling).toBe(1);
    expect(byId['direction-normalise']!.closedForm).toBe(false);
    expect(classes.filter((one) => one.closedForm).map((one) => one.id)).toEqual([
      'order-limit-trim', 'aggregate-rewrite', 'variable-length-guard',
    ]);
    expect(classes.every((one) => one.bar === 24 && !one.clearsBar)).toBe(true);
  });

  it('does not count a gold statement with order/limit or with the same aggregates', () => {
    const classes = classesOf([
      { graph: 'g', qid: 'a', question: 'q', statement: 'MATCH (n) RETURN x LIMIT 3', gold: 'MATCH (n) RETURN x ORDER BY x' },
      { graph: 'g', qid: 'b', question: 'q', statement: 'MATCH (n) RETURN count(x)', gold: 'MATCH (n) RETURN count(x)' },
    ]);
    const byId = Object.fromEntries(classes.map((one) => [one.id, one]));
    expect(byId['order-limit-trim']!.ceiling).toBe(0);
    expect(byId['aggregate-rewrite']!.ceiling).toBe(0);
  });
});

describe('headroomVerdictOf — the 24-net-win bar', () => {
  const one = (id: string, closedForm: boolean, ceiling: number): HeadroomClass => ({
    id, mechanism: 'm', closedForm, ceiling, bar: 24, clearsBar: closedForm && ceiling >= 24, note: 'n',
  });
  it('pre-registers a unique eligible class and retires every other shape', () => {
    expect(headroomVerdictOf([one('a', true, 24)]).action).toBe('preregister');
    expect(headroomVerdictOf([one('a', true, 24), one('b', true, 24)]).action).toBe('no-preregistration');
    expect(headroomVerdictOf([one('a', false, 30)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('Only non-closed-form'),
    });
    expect(headroomVerdictOf([one('a', true, 3), one('b', false, 2)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('No closed-form class'),
    });
  });
});

describe('analyseClauseHeadroom, CLI and main', () => {
  it('joins the fixture into the class report', () => {
    const { dir } = writeFixture();
    const report = analyseClauseHeadroom(dir);
    expect(report.parent).toBe('llm-link-exemplar-mask-resolve-retry-arrow-clauses');
    expect(report.structureStatements).toBe(6);
    expect(report.graphs.company).toBe(6);
    expect(report.graphs.movie).toBe(0);
    expect(report.classes.find((one) => one.id === 'order-limit-trim')!.ceiling).toBe(1);
    expect(report.verdict.action).toBe('no-preregistration');
    expect(report.verdict.candidate).toBeNull();
  });

  it('formats both closed and non-closed classes', () => {
    const base = { id: 'a', mechanism: 'm', ceiling: 1, bar: 24, note: 'n' };
    expect(formatClass({ ...base, closedForm: true, clearsBar: false })).toContain('closed-form)');
    expect(formatClass({ ...base, closedForm: false, clearsBar: true })).toContain('not-closed-form)');
  });

  it('parses arguments and refuses missing or bad ones', () => {
    expect(parseArgs(['--cache', 'c', '--out', 'o'])).toEqual({ cacheDir: 'c', out: 'o' });
    expect(parseArgs(['--out', 'o']).cacheDir).toContain('cypherbench');
    expect(() => parseArgs(['--bad', 'x'])).toThrow('bad argument');
    expect(() => parseArgs(['--cache', 'c'])).toThrow('--out <path> is required');
  });

  it('writes the report and logs the classes and verdict, including the default logger', () => {
    const { dir, out } = writeFixture();
    const lines: string[] = [];
    expect(main(['--cache', dir, '--out', out], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('6 post-normaliser structure statements');
    expect(lines.some((line) => line.includes('class order-limit-trim'))).toBe(true);
    expect(lines.at(-1)).toContain('verdict: no-preregistration');
    expect(JSON.parse(readFileSync(out, 'utf8')).structureStatements).toBe(6);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--cache', dir, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
