/**
 * The round-388 residual ceiling join: the 370 failing CypherBench questions classified, and the
 * zero-call ceiling of every candidate mechanism that could act on them.
 *
 * The fixture is a two-hop chain (Company -[hasBoardMember]-> Person -[bornIn]-> Country) plus
 * one failing question of each residual shape, so the census, the sub-shape counts, the
 * question-conditioned trigger and the CLI all have a concrete row to point at.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BAR_NET_WINS,
  DEFAULT_CACHE,
  FAILURE_GRAPHS,
  analyse,
  censusOf,
  edgeTriples,
  formatCandidates,
  identifierWords,
  main,
  parseArgs,
  parseShardDetails,
  pathNamedByQuestion,
  questionTokens,
  triggerCensus,
  verdictOf,
  walksPath,
} from '../eval/graph/residual-ceiling.js';
import type { CandidateCeiling } from '../eval/graph/residual-ceiling.js';
import { graphSchemaOfBench, parseCypherBenchSchema } from '../eval/graph/schema.js';
import { twoHopPaths, PATH_CAP } from '../eval/graph/path-gap.js';
import type { CypherBenchCase } from '../eval/graph/cypherbench.js';
import type { ShardDetail } from '../eval/graph/residual-ceiling.js';

const SCHEMA_TEXT = JSON.stringify({
  name: 'company',
  entities: [
    { label: 'Company', properties: {} },
    { label: 'Person', properties: {} },
    { label: 'Country', properties: {} },
  ],
  relations: [
    { label: 'hasBoardMember', subj_label: 'Company', obj_label: 'Person', properties: {} },
    { label: 'bornIn', subj_label: 'Person', obj_label: 'Country', properties: {} },
    { label: 'basedIn', subj_label: 'Company', obj_label: 'Country', properties: {} },
  ],
});

const FLAT_TEXT = JSON.stringify({
  name: 'movie',
  entities: [{ label: 'Movie', properties: {} }],
  relations: [],
});

function caseOf(over: Partial<CypherBenchCase> & { qid: string; graph: string }): CypherBenchCase {
  return {
    question: 'q',
    gold: 'MATCH (c:Company) RETURN c.name',
    answer: [],
    ...over,
  };
}

const PATHS = twoHopPaths(graphSchemaOfBench(parseCypherBenchSchema(SCHEMA_TEXT)), PATH_CAP);

describe('parseShardDetails', () => {
  it('reads qid, outcome and the optional query, and drops everything else', () => {
    const parsed = parseShardDetails(JSON.stringify({
      details: [
        { qid: 'a', outcome: 'passed', passes: 3, statement: 'MATCH (n) RETURN n' },
        { qid: 'b', outcome: 'failed', query: 'MATCH (n) RETURN n' },
      ],
    }), 'shard');
    expect(parsed).toEqual([
      { qid: 'a', outcome: 'passed' },
      { qid: 'b', outcome: 'failed', query: 'MATCH (n) RETURN n' },
    ]);
  });

  it('refuses malformed documents instead of inventing a row', () => {
    expect(() => parseShardDetails('not json', 'shard')).toThrow(/shard: not JSON/);
    expect(() => parseShardDetails('[]', 'shard')).toThrow(/expected an object/);
    expect(() => parseShardDetails('{}', 'shard')).toThrow(/details must be a list/);
    expect(() => parseShardDetails('{"details":[null]}', 'shard')).toThrow(/details\[0\] needs a string qid and outcome/);
    expect(() => parseShardDetails('{"details":[{"qid":1,"outcome":"passed"}]}', 'shard')).toThrow(/details\[0\]/);
    expect(() => parseShardDetails('{"details":[{"qid":"a","outcome":"failed","query":7}]}', 'shard')).toThrow(/query must be a string/);
  });
});

describe('question and path matching', () => {
  it('splits an identifier the way a question would spell it', () => {
    expect(identifierWords('hasBoardMember')).toEqual(['has', 'board', 'member']);
    expect(identifierWords('fictional_character')).toEqual(['fictional', 'character']);
    expect(identifierWords('Country')).toEqual(['country']);
    expect(questionTokens('???').size).toBe(0);
  });

  it('recognises a question that names all three labels of a rendered path', () => {
    const path = PATHS.find((one) => one.from === 'Company' && one.second === 'bornIn');
    expect(path).toBeDefined();
    const tokens = questionTokens('Which company has a person born in a country?');
    expect(tokens.has('company')).toBe(true);
    expect(pathNamedByQuestion('Which company has a person born in a country?', path!)).toBe(true);
    expect(pathNamedByQuestion('Which movie won an award?', path!)).toBe(false);
  });

  it('parses edges in both directions and matches a chain only when both steps connect', () => {
    expect(edgeTriples('MATCH (c:Company)-[:hasBoardMember]->(p:Person)<-[:bornIn]-(u:Country) RETURN c'))
      .toEqual([
        { from: 'Company', type: 'hasBoardMember', to: 'Person' },
        { from: 'Country', type: 'bornIn', to: 'Person' },
      ]);
    const path = { from: 'Company', first: 'hasBoardMember', mid: 'Person', second: 'bornIn', to: 'Country', key: 'k' };
    expect(walksPath('MATCH (c:Company)-[:hasBoardMember]->(p:Person)-[:bornIn]->(u:Country) RETURN c', path)).toBe(true);
    expect(walksPath('MATCH (c:Company)-[:hasBoardMember]->(p:Person)<-[:bornIn]-(u:Country) RETURN c', path)).toBe(true);
    expect(walksPath('MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c', path)).toBe(false);
    expect(walksPath('MATCH (c:Company)-[:basedIn]->(u:Country) RETURN c', path)).toBe(false);
  });
});

describe('censusOf', () => {
  const cases: readonly CypherBenchCase[] = [
    caseOf({ qid: 'pass', graph: 'company' }),
    caseOf({
      qid: 'case',
      graph: 'company',
      gold: "MATCH (c:Company {name: 'Acme'}) RETURN c.name",
    }),
    caseOf({
      qid: 'distinct-same',
      graph: 'company',
      gold: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) WITH DISTINCT c RETURN c.name',
    }),
    caseOf({
      qid: 'distinct-diff',
      graph: 'company',
      gold: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) WITH DISTINCT c RETURN c.name',
    }),
    caseOf({
      qid: 'structure-same',
      graph: 'company',
      gold: 'MATCH (c:Company)-[:basedIn]->(u:Country) RETURN c.name, u.name',
    }),
    caseOf({
      qid: 'structure-wider',
      graph: 'company',
      gold: 'MATCH (c:Company)-[:basedIn]->(u:Country) RETURN c.name',
    }),
    caseOf({
      qid: 'edge',
      graph: 'company',
      gold: 'MATCH (c:Company)-[r0:hasBoardMember]->(p:Person) WHERE r0.start_year IS NOT NULL RETURN p.name',
    }),
    caseOf({
      qid: 'constant',
      graph: 'company',
      gold: "MATCH (c:Company {name: 'Acme'}) RETURN c.name",
    }),
    caseOf({ qid: 'none', graph: 'company' }),
  ];
  const shards = new Map<string, readonly ShardDetail[]>([['company', [
    { qid: 'pass', outcome: 'passed' },
    { qid: 'case', outcome: 'failed', query: "MATCH (c:Company {name: 'acme'}) RETURN c.name" },
    { qid: 'distinct-same', outcome: 'failed', query: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name' },
    { qid: 'distinct-diff', outcome: 'failed', query: 'MATCH (c:Company)-[:basedIn]->(u:Country) RETURN c.name' },
    { qid: 'structure-same', outcome: 'failed', query: 'MATCH (c:Company)-[:basedIn]->(u:Country) RETURN c.name, u.name' },
    { qid: 'structure-wider', outcome: 'failed', query: 'MATCH (c:Company)-[:basedIn]->(u:Country) RETURN c.name, u.name' },
    { qid: 'edge', outcome: 'failed', query: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN p.name' },
    { qid: 'constant', outcome: 'failed', query: "MATCH (c:Company {name: 'Initech'}) RETURN c.name" },
    { qid: 'none', outcome: 'rejected' },
  ]]]);

  it('counts every shape and the structure and distinct sub-shapes', () => {
    const census = censusOf(shards, cases);
    expect(census.questions).toBe(9);
    expect(census.failures).toBe(8);
    expect(census.kinds).toEqual({
      'no-statement': 1,
      constant: 1,
      case: 1,
      'edge-property': 1,
      distinct: 2,
      structure: 2,
    });
    expect(census.subShapes.structureTotal).toBe(2);
    expect(census.subShapes.structureSameEdges).toBe(2);
    expect(census.subShapes.structureSameEdgesSameProjection).toBe(1);
    expect(census.subShapes.structureWider).toBe(1);
    expect(census.subShapes.distinctTotal).toBe(2);
    expect(census.subShapes.distinctSameEdges).toBe(1);
    expect(census.subShapes.distinctSameEdgesSameProjection).toBe(1);
    expect(census.graphs['company']?.failures).toBe(8);
  });

  it('refuses a question the corpus does not hold and an outcome it does not know', () => {
    const missing = new Map<string, readonly ShardDetail[]>([['company', [{ qid: 'ghost', outcome: 'failed' }]]]);
    expect(() => censusOf(missing, cases)).toThrow(/corpus holds no question ghost/);
    const odd = new Map<string, readonly ShardDetail[]>([['company', [{ qid: 'pass', outcome: 'exploded' }]]]);
    expect(() => censusOf(odd, cases)).toThrow(/outcome this census does not know: exploded/);
  });

  it('counts the question-conditioned trigger and the failures whose gold walks the path', () => {
    const triggerCases: readonly CypherBenchCase[] = [
      caseOf({
        qid: 'walk',
        graph: 'company',
        question: 'Which company has a person born in a country?',
        gold: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person)-[:bornIn]->(u:Country) RETURN c.name',
      }),
      caseOf({
        qid: 'named-not-walked',
        graph: 'company',
        question: 'Which company has a person born in a country?',
        gold: 'MATCH (c:Company)-[:basedIn]->(u:Country) RETURN c.name',
      }),
      caseOf({ qid: 'unrelated', graph: 'company', question: 'How many movies?', gold: 'MATCH (m:Movie) RETURN m' }),
      caseOf({ qid: 'passed-walk', graph: 'company', question: 'Which company has a person born in a country?', gold: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person)-[:bornIn]->(u:Country) RETURN c.name' }),
    ];
    const triggerShards = new Map<string, readonly ShardDetail[]>([['company', [
      { qid: 'walk', outcome: 'failed', query: 'MATCH (c:Company) RETURN c.name' },
      { qid: 'named-not-walked', outcome: 'failed', query: 'MATCH (c:Company) RETURN c.name' },
      { qid: 'unrelated', outcome: 'failed', query: 'MATCH (m:Movie) RETURN m' },
      { qid: 'passed-walk', outcome: 'passed' },
    ]]]);
    const paths = new Map([['company', PATHS], ['movie', []]]);
    const triggers = triggerCensus(triggerShards, triggerCases, paths);
    expect(triggers.triggeredQuestions).toBe(3);
    expect(triggers.triggeredFailures).toBe(2);
    expect(triggers.walkedFailures).toBe(1);
    expect(triggers.graphsWithPaths).toBe(1);
  });

  it('refuses a missing corpus question and treats a graph without paths as empty', () => {
    const missing = new Map<string, readonly ShardDetail[]>([['company', [{ qid: 'ghost', outcome: 'failed' }]]]);
    expect(() => triggerCensus(missing, cases, new Map([['company', PATHS]]))).toThrow(/question text cannot be matched/);
    const noPaths = new Map<string, readonly ShardDetail[]>([['company', [{ qid: 'walk', outcome: 'failed' }]]]);
    const found = triggerCensus(noPaths, [caseOf({ qid: 'walk', graph: 'company', question: 'Which company has a person born in a country?' })], new Map());
    expect(found).toEqual({ triggeredQuestions: 0, triggeredFailures: 0, walkedFailures: 0, graphsWithPaths: 0 });
  });
});

function writeFixture(): { dir: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'residual-ceiling-'));
  const cases: Record<string, unknown>[] = [];
  const add = (qid: string, graph: string, question: string, gold: string): void => {
    cases.push({ qid, graph, nl_question: question, gold_cypher: gold, answer_json: '[]' });
  };
  add('pass', 'company', 'Which company?', 'MATCH (c:Company) RETURN c.name');
  add('case', 'company', 'Which company named Acme?', "MATCH (c:Company {name: 'Acme'}) RETURN c.name");
  add('distinct', 'company', 'Which companies have board members?', 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) WITH DISTINCT c RETURN c.name');
  add('structure', 'company', 'Which company has a person born in a country?', 'MATCH (c:Company)-[:hasBoardMember]->(p:Person)-[:bornIn]->(u:Country) RETURN c.name, p.name');
  add('constant', 'company', 'Which company named Acme?', "MATCH (c:Company {name: 'Acme'}) RETURN c.name");
  add('edge', 'company', 'Which company board member started in a year?', 'MATCH (c:Company)-[r0:hasBoardMember]->(p:Person) WHERE r0.start_year IS NOT NULL RETURN p.name');
  add('quote-bug', 'company', 'Which company?', "MATCH (c:Company {name: 'Acme'}) RETURN c.name");
  add('none', 'company', 'Which company?', 'MATCH (c:Company) RETURN c.name');
  for (const graph of FAILURE_GRAPHS) {
    if (graph !== 'company') add(`flat-${graph}`, graph, 'Which movie?', 'MATCH (m:Movie) RETURN m.title');
  }
  writeFileSync(join(dir, 'test.json'), JSON.stringify(cases));
  for (const graph of FAILURE_GRAPHS) {
    writeFileSync(join(dir, `${graph}_schema.json`), graph === 'company' ? SCHEMA_TEXT : FLAT_TEXT);
  }
  const details: Record<string, Record<string, unknown>[]> = { company: [
    { qid: 'pass', outcome: 'passed' },
    { qid: 'case', outcome: 'failed', query: "MATCH (c:Company {name: 'acme'}) RETURN c.name" },
    { qid: 'distinct', outcome: 'failed', query: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN c.name' },
    { qid: 'structure', outcome: 'failed', query: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person)-[:bornIn]->(u:Country) RETURN c.name' },
    { qid: 'constant', outcome: 'failed', query: "MATCH (c:Company {name: 'Initech'}) RETURN c.name" },
    { qid: 'edge', outcome: 'failed', query: 'MATCH (c:Company)-[:hasBoardMember]->(p:Person) RETURN p.name' },
    { qid: 'quote-bug', outcome: 'failed', query: "MATCH (c:Company {name: 'Acme'}) RETURN c.name" },
    { qid: 'none', outcome: 'rejected' },
  ] };
  for (const graph of FAILURE_GRAPHS) {
    if (graph === 'company') continue;
    details[graph] = [{ qid: `flat-${graph}`, outcome: 'passed' }];
  }
  for (const graph of FAILURE_GRAPHS) {
    writeFileSync(join(dir, `real-${graph}.json`), JSON.stringify({ graph, details: details[graph] }));
  }
  return { dir, out: join(dir, 'out', 'report.json') };
}

describe('analyse and the verdict', () => {
  it('joins a fixture cache into a census with every candidate below the bar', () => {
    const { dir } = writeFixture();
    const report = analyse(dir);
    expect(report.questions).toBe(14);
    expect(report.failures).toBe(7);
    expect(report.kinds).toEqual({
      'no-statement': 1,
      constant: 1,
      case: 1,
      'edge-property': 1,
      distinct: 1,
      structure: 2,
    });
    expect(report.pathTrigger.triggeredQuestions).toBe(1);
    expect(report.pathTrigger.triggeredFailures).toBe(1);
    expect(report.pathTrigger.walkedFailures).toBe(1);
    const byId = new Map(report.candidates.map((one) => [one.id, one]));
    expect(byId.get('case-recasing')?.ceiling).toBe(1);
    expect(byId.get('distinct-add')?.ceiling).toBe(1);
    expect(byId.get('edge-property-constraint')?.ceiling).toBe(1);
    expect(byId.get('statement-recovery')?.ceiling).toBe(1);
    expect(byId.get('question-conditioned-path-block')?.ceiling).toBe(1);
    expect(report.candidates.every((one) => one.bar === BAR_NET_WINS && one.clearsBar === false)).toBe(true);
    expect(report.verdict.action).toBe('no-preregistration');
    expect(report.verdict.candidate).toBeNull();
  });

  it('pre-registers only a unique candidate that clears the bar', () => {
    const base: Omit<CandidateCeiling, 'id' | 'ceiling' | 'clearsBar'> = {
      mechanism: 'm', bar: BAR_NET_WINS, detail: {}, note: 'n',
    };
    const below = verdictOf([{ ...base, id: 'a', ceiling: 1, clearsBar: false }]);
    expect(below.action).toBe('no-preregistration');
    expect(below.reason).toMatch(/No candidate/);
    const one = verdictOf([
      { ...base, id: 'a', ceiling: 24, clearsBar: true },
      { ...base, id: 'b', ceiling: 3, clearsBar: false },
    ]);
    expect(one.action).toBe('preregister');
    expect(one.candidate).toBe('a');
    const two = verdictOf([
      { ...base, id: 'a', ceiling: 30, clearsBar: true },
      { ...base, id: 'b', ceiling: 25, clearsBar: true },
    ]);
    expect(two.action).toBe('no-preregistration');
    expect(two.reason).toMatch(/More than one candidate/);
  });

  it('formats one line per candidate', () => {
    const { dir } = writeFixture();
    const lines = formatCandidates(analyse(dir));
    expect(lines.length).toBe(5);
    expect(lines[0]).toMatch(/case-recasing: ceiling 1 \/ bar 24/);
    expect(lines.join('\n')).toContain('below bar');
    const clearing = { ...analyse(dir), candidates: [{ id: 'x', mechanism: 'm', ceiling: 30, bar: 24, clearsBar: true, detail: {}, note: 'n' }] };
    expect(formatCandidates(clearing)[0]).toContain('(clears)');
  });

  it('refuses a cache that is missing a graph shard or schema', () => {
    const { dir } = writeFixture();
    const empty = mkdtempSync(join(tmpdir(), 'residual-ceiling-empty-'));
    expect(() => analyse(dir.replace(dir, empty))).toThrow();
  });
});

describe('the CLI', () => {
  it('parses the cache and out flags, and refuses a missing out or unknown flag', () => {
    expect(parseArgs(['--cache', '/tmp/x', '--out', '/tmp/y'])).toEqual({ cacheDir: '/tmp/x', out: '/tmp/y' });
    expect(parseArgs(['--out', '/tmp/y'])).toEqual({ cacheDir: DEFAULT_CACHE, out: '/tmp/y' });
    expect(() => parseArgs([])).toThrow(/usage|--out/);
    expect(() => parseArgs(['--bogus', 'x'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--out'])).toThrow(/bad argument/);
  });

  it('writes the report and prints the verdict', () => {
    const { dir, out } = writeFixture();
    const lines: string[] = [];
    const code = main(['--cache', dir, '--out', out], { log: (line) => { lines.push(line); } });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { verdict: { action: string }; failures: number };
    expect(written.failures).toBe(7);
    expect(written.verdict.action).toBe('no-preregistration');
    expect(lines.some((line) => line.includes('residual-ceiling: 7 failures of 14'))).toBe(true);
    expect(lines.some((line) => line.startsWith('verdict: no-preregistration'))).toBe(true);
  });

  it('prints to the console when no logger is injected', () => {
    const { dir, out } = writeFixture();
    expect(main(['--cache', dir, '--out', out])).toBe(0);
  });
});
