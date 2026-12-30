import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import {
  ARM,
  DEFAULT_SLICE_CAP_CNY,
  DEFAULT_FULL_CAP_CNY,
  EXPECTED_FAILURES,
  FULL_BAR_FIXES,
  FULL_BASELINE,
  FULL_TOTAL,
  MECHANISM_ID,
  MAX_CELL_CHARS,
  MAX_PREVIEW_ROWS,
  SLICE_MIN_FIXES,
  SLICE_QUOTA,
  SLICE_SIZE,
  SOTA_CORRECT,
  buildRepairMessages,
  estimateRepairCny,
  extractRepairQuery,
  loadShard,
  main,
  mergeRepairReports,
  parseArgs,
  postClauseFailures,
  requireClearedSliceReport,
  previewRows,
  repairGraph,
  runCli,
  selectFailures,
  selectionRank,
  stageCapFor,
} from '../eval/graph/repair-arm.js';
import type { RepairCase, RepairFailure, RepairGraphReport } from '../eval/graph/repair-arm.js';
import { RepairError, REGISTRATION } from '../eval/graph/repair-arm.js';
import type { ReplayReading } from '../eval/graph/clause-replay.js';
import type { EngineRows } from '../eval/graph/fidelity.js';
import type { CypherBenchGraph } from '../eval/graph/cypherbench.js';
import { parseCypherBench } from '../eval/graph/cypherbench.js';

const SCHEMA = JSON.stringify({
  name: 'test',
  entities: [{ label: 'Character', properties: { name: 'str', born: 'str', tags: 'list[str]' } }],
  relations: [],
});

interface CaseSpec {
  readonly qid: string;
  readonly question: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly outcome: string;
  readonly statement?: string;
  readonly errorCode?: string;
  readonly error?: string;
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

function shardJson(cases: readonly CaseSpec[]): string {
  return JSON.stringify({
    graph: 'nba',
    arm: 'llm-link-exemplar-mask-resolve-retry-arrow',
    model: 'deepseek-chat',
    details: cases.map((one) => ({
      qid: one.qid,
      outcome: one.outcome,
      ...(one.statement === undefined ? {} : { statement: one.statement }),
      ...(one.errorCode === undefined ? {} : { errorCode: one.errorCode }),
      ...(one.error === undefined ? {} : { error: one.error }),
    })),
  });
}

const NAME_GOLD = 'MATCH (c:Character) RETURN c.name';
const DISTINCT_GOLD = 'MATCH (n:Character) WITH DISTINCT n RETURN n.name';

const CASES: readonly CaseSpec[] = [
  {
    qid: 'q1',
    question: 'Which names?',
    gold: NAME_GOLD,
    answer: [['Bob']],
    outcome: 'failed',
    statement: 'MATCH (c:Character) RETURN c.born',
    errorCode: 'NL2C_E_ENGINE_FAILED',
    error: 'engine rejected the name',
  },
  {
    qid: 'q2',
    question: 'What are the names of characters?',
    gold: DISTINCT_GOLD,
    answer: [['Alice']],
    outcome: 'failed',
    statement: 'MATCH (c:Character) RETURN DISTINCT c.name',
  },
  {
    qid: 'q3',
    question: 'What are the names of characters?',
    gold: DISTINCT_GOLD,
    answer: [['Alice']],
    outcome: 'passed',
    statement: 'MATCH (d:Character) RETURN DISTINCT d.name',
  },
  {
    qid: 'q4',
    question: 'Which names?',
    gold: NAME_GOLD,
    answer: [['Bob']],
    outcome: 'failed',
  },
];

const FAIL_COUNTS = { nba: CASES.length } as unknown as Readonly<Record<CypherBenchGraph, number>>;

interface Fixture {
  readonly dir: string;
  readonly corpus: string;
  readonly schema: string;
  readonly baseline: string;
  readonly sliceReport: string;
}

function fixture(cases: readonly CaseSpec[] = CASES): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'repair-arm-'));
  const corpus = join(dir, 'test.json');
  const schema = join(dir, 'nba_schema.json');
  const baseline = join(dir, 'real-nba.json');
  writeFileSync(corpus, corpusJson(cases));
  writeFileSync(schema, SCHEMA);
  writeFileSync(baseline, shardJson(cases));
  const sliceReport = join(dir, 'slice-report.json');
  writeFileSync(sliceReport, JSON.stringify({
    stage: 'slice',
    verdict: 'cleared',
    selected: 120,
    fixed: 23,
    costCny: 1,
  }));
  return { dir, corpus, schema, baseline, sliceReport };
}

function rowsOf(values: readonly (readonly unknown[])[], columns: readonly string[] = ['name']): EngineRows {
  return {
    columns,
    rows: values.map((row) => Object.fromEntries(row.map((cell, index) => [columns[index] ?? `c${String(index)}`, cell]))),
  };
}

function response(text: string, usage?: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number }): LlmResponse {
  return { text, model: 'deepseek-chat', ...(usage === undefined ? {} : { usage }) };
}

function providerOf(complete: (request: LlmRequest) => Promise<LlmResponse>, model = 'deepseek-chat'): LlmProvider {
  return { id: 'test-provider', model, complete };
}

function caseOf(content: string): string {
  const match = /^Question: (.*)$/m.exec(content);
  if (match === null) throw new Error(`no question in prompt: ${content}`);
  return match[1] as string;
}

function standardRun(seen?: string[]): (statement: string) => Promise<EngineRows> {
  const replies = new Map<string, EngineRows>([
    ['MATCH (c:Character) RETURN c.born', rowsOf([['wrong']])],
    ['MATCH (c:Character) RETURN DISTINCT c.name', rowsOf([['wrong']])],
    ['MATCH (c:Character) WITH DISTINCT c RETURN c.name', rowsOf([['wrong']])],
    ['MATCH (d:Character) RETURN DISTINCT d.name', rowsOf([['Alice']])],
    ['MATCH (d:Character) WITH DISTINCT d RETURN d.name', rowsOf([['wrong']])],
    ['MATCH (c:Character) RETURN c.name AS n1', rowsOf([['Bob']])],
    ['MATCH (c2:Character) RETURN c2.name AS n2', rowsOf([['Alice']])],
    ['MATCH (d2:Character) RETURN d2.name AS n3', rowsOf([['Alice']])],
  ]);
  return async (statement: string) => {
    seen?.push(statement);
    if (statement === 'MATCH (c:Character) RETURN c.born') throw new Error('store rejected the recorded query');
    const result = replies.get(statement);
    if (result === undefined) throw new Error(`unexpected statement: ${statement}`);
    return result;
  };
}

function standardProvider(usage?: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number }): LlmProvider {
  return providerOf(async (request) => {
    const content = request.messages[0]!.content as string;
    const question = caseOf(content);
    if (question === 'Which names?') return response(JSON.stringify({ query: 'MATCH (c:Character) RETURN c.name AS n1', kind: 'TABLE' }), usage);
    if (content.includes('MATCH (c:Character) WITH DISTINCT c RETURN c.name')) {
      return response(JSON.stringify({ query: 'MATCH (c2:Character) RETURN c2.name AS n2', kind: 'TABLE' }), usage);
    }
    if (content.includes('MATCH (d:Character) WITH DISTINCT d RETURN d.name')) {
      return response(JSON.stringify({ query: 'MATCH (d2:Character) RETURN d2.name AS n3', kind: 'TABLE' }), usage);
    }
    throw new Error(`unexpected prompt: ${content}`);
  });
}

function replayOf(graph: string, cases: ReplayReading['cases'], before: number, after: number): ReplayReading {
  return {
    graph,
    arm: 'replayed',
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
    barNetWins: 24,
    pass: false,
    verdict: 'below-bar',
    rules: {},
    baselineRecheck: { checked: 0, agreed: 0, disagreed: [] },
    cases,
  };
}

describe('registration — the frozen denominator and its gates', () => {
  it('adds the graph allocations to no more than the stage cap', () => {
    expect(REGISTRATION.mechanism).toBe(MECHANISM_ID);
    expect(REGISTRATION.arm).toBe(ARM);
    expect(REGISTRATION.total).toBe(FULL_TOTAL);
    expect(REGISTRATION.baselinePassed).toBe(FULL_BASELINE);
    expect(REGISTRATION.sotaCorrect).toBe(SOTA_CORRECT);
    expect(REGISTRATION.fullBarFixes).toBe(FULL_BAR_FIXES);
    expect(REGISTRATION.sliceSize).toBe(SLICE_SIZE);
    expect(REGISTRATION.sliceMinFixes).toBe(SLICE_MIN_FIXES);
    expect(REGISTRATION.stageCapsCny).toEqual({ slice: DEFAULT_SLICE_CAP_CNY, full: DEFAULT_FULL_CAP_CNY });
    expect(Object.values(EXPECTED_FAILURES).reduce((sum, value) => sum + value, 0)).toBe(331);
    expect(Object.values(SLICE_QUOTA).reduce((sum, value) => sum + value, 0)).toBe(SLICE_SIZE);
    const sliceCaps = Object.keys(EXPECTED_FAILURES).map((graph) => stageCapFor(graph as CypherBenchGraph, 'slice'));
    const fullCaps = Object.keys(EXPECTED_FAILURES).map((graph) => stageCapFor(graph as CypherBenchGraph, 'full'));
    expect(sliceCaps.reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(DEFAULT_SLICE_CAP_CNY);
    expect(fullCaps.reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(DEFAULT_FULL_CAP_CNY);
    expect(stageCapFor('movie', 'slice')).toBeGreaterThan(0);
    expect(stageCapFor('bogus' as CypherBenchGraph, 'slice')).toBe(0);
    expect(stageCapFor('bogus' as CypherBenchGraph, 'full')).toBe(0);
  });
});

describe('loadShard — a frozen shard is read or refused by name', () => {
  it('reads every optional field', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-shard-'));
    const path = join(dir, 'shard.json');
    writeFileSync(path, JSON.stringify({
      graph: 'nba',
      arm: 'an-arm',
      model: 'a-model',
      details: [{
        qid: 'q1',
        passes: 2,
        outcome: 'failed',
        query: 'q',
        statement: 's',
        errorCode: 'E',
        error: 'boom',
        answerRows: 3,
        predictedRows: 1,
      }],
    }));
    expect(loadShard(path)).toEqual({
      graph: 'nba',
      arm: 'an-arm',
      model: 'a-model',
      details: [{
        qid: 'q1',
        passes: 2,
        outcome: 'failed',
        query: 'q',
        statement: 's',
        errorCode: 'E',
        error: 'boom',
        answerRows: 3,
        predictedRows: 1,
      }],
    });
  });

  it('refuses missing, malformed and wrongly shaped shards', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-shard-'));
    expect(() => loadShard(join(dir, 'missing.json'))).toThrow('missing frozen baseline shard');
    const write = (name: string, text: string): string => {
      const path = join(dir, name);
      writeFileSync(path, text);
      return path;
    };
    expect(() => loadShard(write('bad.json', 'not json'))).toThrow('not JSON');
    expect(() => loadShard(write('arr.json', '[]'))).toThrow('expected an object');
    expect(() => loadShard(write('nodetails.json', '{"graph":"nba","arm":"a"}'))).toThrow('details must be a list');
    expect(() => loadShard(write('noarm.json', '{"graph":"nba","details":[]}'))).toThrow('graph and arm must be strings');
    expect(() => loadShard(write('detail.json', '{"graph":"nba","arm":"a","details":[1]}'))).toThrow('details[0] is not an object');
    expect(() => loadShard(write('qid.json', '{"graph":"nba","arm":"a","details":[{"qid":1,"outcome":"passed"}]}')))
      .toThrow('needs qid and outcome strings');
  });
});

describe('selection — deterministic slice independent of file order', () => {
  const failures = Array.from({ length: 20 }, (_, index) => ({ qid: `q${String(index)}` })) as unknown as readonly RepairFailure[];

  it('ranks by a stable hash and selects the registered quota', () => {
    expect(selectionRank('nba', 'q1')).toBe(selectionRank('nba', 'q1'));
    expect(selectionRank('nba', 'q1')).not.toBe(selectionRank('movie', 'q1'));
    const forward = selectFailures('nba', failures, 'slice');
    const shuffled = selectFailures('nba', [...failures].reverse(), 'slice');
    expect(forward).toHaveLength(4);
    expect(forward.map((one) => one.qid)).toEqual(shuffled.map((one) => one.qid));
    expect(selectFailures('nba', failures, 'full')).toHaveLength(20);
  });

  it('orders ties by qid and refuses an unknown graph on slice', () => {
    const same = [
      { qid: 'b', graph: 'nba' },
      { qid: 'a', graph: 'nba' },
    ] as unknown as readonly RepairFailure[];
    const picks = selectFailures('nba', same, 'slice');
    expect(picks.map((one) => one.qid)).toEqual(['a', 'b']);
    const tie = selectFailures('nba', [
      { qid: 'dup', graph: 'nba' },
      { qid: 'dup', graph: 'nba' },
    ] as unknown as readonly RepairFailure[], 'full');
    expect(tie).toHaveLength(2);
    expect(() => selectFailures('bogus' as CypherBenchGraph, failures, 'slice')).toThrow('no slice quota for graph bogus');
  });
});

describe('postClauseFailures — only failures, with the statement the shipped arm sent', () => {
  const corpus = parseCypherBench(corpusJson(CASES));
  const schemaText = SCHEMA;
  const shard = loadShard(fixture().baseline);
  const replay = replayOf('nba', [
    { qid: 'q1', before: false, after: false, changed: false, rules: [] },
    { qid: 'q2', before: false, after: false, changed: true, rules: ['distinct-grain-lift'] },
    { qid: 'q3', before: true, after: false, changed: true, rules: ['distinct-grain-lift'] },
    { qid: 'q4', before: false, after: false, changed: false, rules: [] },
    { qid: 'q1', before: false, after: true, changed: false, rules: [] },
    { qid: 'ghost', before: false, after: false, changed: false, rules: [] },
  ], 1, 1);

  it('rewrites changed statements, keeps missing ones, and marks lost regressions', () => {
    const failures = postClauseFailures({ graph: 'nba', corpus, schemaText, shard, replay });
    expect(failures.map((one) => one.qid)).toEqual(['q1', 'q2', 'q3', 'q4']);
    expect(failures.find((one) => one.qid === 'q2')?.statement)
      .toBe('MATCH (c:Character) WITH DISTINCT c RETURN c.name');
    expect(failures.find((one) => one.qid === 'q3')?.fixedBefore).toBe(true);
    expect(failures.find((one) => one.qid === 'q4')?.statement).toBe('');
    expect(failures.find((one) => one.qid === 'q1')?.errorCode).toBe('NL2C_E_ENGINE_FAILED');
    expect(failures.find((one) => one.qid === 'q1')?.error).toBe('engine rejected the name');
  });

  it('skips a replay case whose question or detail is missing', () => {
    const ghostReplay = replayOf('nba', [{ qid: 'nope', before: false, after: false, changed: false, rules: [] }], 0, 0);
    expect(postClauseFailures({ graph: 'nba', corpus, schemaText, shard, replay: ghostReplay })).toEqual([]);
    const withoutQ3 = { ...shard, details: shard.details.filter((one) => one.qid !== 'q3') };
    const partial = postClauseFailures({ graph: 'nba', corpus, schemaText, shard: withoutQ3, replay });
    expect(partial.map((one) => one.qid)).toEqual(['q1', 'q2', 'q4']);
  });
});

describe('previewRows, messages and reply parsing', () => {
  it('bounds the preview, clipping long cells and naming empty results', () => {
    const long = 'x'.repeat(MAX_CELL_CHARS + 10);
    const many = rowsOf([
      [long],
      [42],
      [{ nested: true }],
      ['fourth'],
    ]);
    const preview = previewRows(many);
    expect(preview).toContain(`returned 4 row(s)`);
    expect(preview).toContain('…');
    expect(preview).toContain('+1 more rows');
    expect(preview).toContain('42');
    expect(preview).toContain('{"nested":true}');
    expect(previewRows(rowsOf([], ['name', 'age']))).toBe('The statement ran and returned no rows. Columns: name, age.');
    expect(previewRows({ columns: [], rows: [] })).toBe('The statement ran and returned no rows. Columns: (none).');
  });

  it('builds one self-contained repair prompt', () => {
    const failure: RepairFailure = {
      qid: 'q1',
      graph: 'nba',
      question: 'Which names?',
      answer: [['Bob']],
      gold: NAME_GOLD,
      statement: 'MATCH (c:Character) RETURN c.born',
      outcome: 'failed',
    };
    const messages = buildRepairMessages('SCHEMA-TEXT', failure, 'no rows');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('user');
    const content = messages[0]?.content as string;
    expect(content).toContain('SCHEMA-TEXT');
    expect(content).toContain('Question: Which names?');
    expect(content).toContain('Previous query:\nMATCH (c:Character) RETURN c.born');
    expect(content).toContain('Execution: no rows');
    expect(content).toContain('"kind"');
  });

  it('accepts only one read-only Cypher query with a declared kind', () => {
    expect(extractRepairQuery('```json\n{"query":"MATCH (n) RETURN n;","kind":"TABLE"}\n```')).toBe('MATCH (n) RETURN n');
    expect(extractRepairQuery('{"query":"CREATE (n)","kind":"TABLE"}')).toBeUndefined();
    expect(extractRepairQuery('{"query":"MATCH (n) RETURN n; MATCH (m) RETURN m","kind":"TABLE"}')).toBeUndefined();
    expect(extractRepairQuery('{"query":"","kind":"TABLE"}')).toBeUndefined();
    expect(extractRepairQuery('{"kind":"TABLE"}')).toBeUndefined();
    expect(extractRepairQuery('{"query":"MATCH (n) RETURN n","kind":"BOGUS"}')).toBeUndefined();
    expect(extractRepairQuery('no json here')).toBeUndefined();
  });

  it('prices a stage before calling and returns nothing for an unknown model', () => {
    expect(estimateRepairCny('deepseek-chat', 4000, 0)).toBe(0);
    expect(estimateRepairCny('deepseek-chat', 4000, 10)).toBeGreaterThan(0);
    expect(estimateRepairCny('unknown-model', 4000, 10)).toBeUndefined();
  });
});

describe('repairGraph — conditional one-turn repair over frozen failures', () => {
  it('repairs only failing questions, preserves lost-regression accounting and merges costs', async () => {
    const files = fixture();
    const lines: string[] = [];
    const seen: string[] = [];
    const report = await repairGraph({
      graph: 'nba',
      stage: 'full',
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      sliceReportPath: files.sliceReport,
      run: standardRun(seen),
      provider: standardProvider({ promptTokens: 100, completionTokens: 20, cachedPromptTokens: 5 }),
      expectedFailures: FAIL_COUNTS,
      concurrency: 2,
      now: () => '2026-12-30T00:00:00.000Z',
      log: (line) => lines.push(line),
    });
    expect(report.graph).toBe('nba');
    expect(report.stage).toBe('full');
    expect(report.mechanism).toBe(MECHANISM_ID);
    expect(report.arm).toBe(ARM);
    expect(report.model).toBe('deepseek-chat');
    expect(report.provider).toBe('test-provider');
    expect(report.generatedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(report.replay).toEqual({
      before: { passed: 1, total: 4 },
      after: { passed: 0, total: 4 },
      gained: 0,
      lost: 1,
    });
    expect(report.expectedFailures).toBe(4);
    expect(report.actualFailures).toBe(4);
    expect(report.repairableFailures).toBe(3);
    expect(report.selected).toBe(4);
    expect(report.fixed).toBe(3);
    expect(report.fixedBefore).toBe(1);
    expect(report.cases).toHaveLength(4);
    const byQid = new Map(report.cases.map((one) => [one.qid, one]));
    expect(byQid.get('q1')?.reason).toBe('fixed');
    expect(byQid.get('q2')?.reason).toBe('fixed');
    expect(byQid.get('q3')?.reason).toBe('fixed');
    expect(byQid.get('q4')?.reason).toBe('unrepairable');
    expect(byQid.get('q4')?.selected).toBe(true);
    expect(byQid.get('q1')?.feedback).toContain('The engine refused the statement: NL2C_E_ENGINE_FAILED');
    expect(byQid.get('q2')?.feedback).toContain('returned 1 row(s)');
    expect(byQid.get('q3')?.feedback).toContain('returned 1 row(s)');
    expect(report.tokens).toEqual({ promptTokens: 300, completionTokens: 60, cachedPromptTokens: 15 });
    expect(report.costCny).toBeGreaterThan(0);
    expect(report.estimateCny).toBeGreaterThan(0);
    expect(report.capCny).toBe(stageCapFor('nba', 'full'));
    expect(report.gate).toEqual({ allowed: true });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('nba: full 3/4 fixed');
    expect(seen).toContain('MATCH (c:Character) WITH DISTINCT c RETURN c.name');
  });

  it('omits cached tokens when the provider does not report usage', async () => {
    const files = fixture();
    const report = await repairGraph({
      graph: 'nba',
      stage: 'slice',
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      run: standardRun(),
      provider: standardProvider(),
      expectedFailures: FAIL_COUNTS,
      now: () => '2026-12-30T00:00:00.000Z',
    });
    expect(report.tokens).toEqual({ promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
    expect(report.costCny).toBe(0);
    expect(report.gate.allowed).toBe(true);
    expect(report.selected).toBe(4);
  });

  it('records provider errors, unparsable replies, wrong repairs and engine failures without aborting', async () => {
    const files = fixture();
    const provider = providerOf(async (request) => {
      const content = request.messages[0]!.content as string;
      if (content.includes('RETURN c.born')) throw new Error('provider down');
      if (content.includes('WITH DISTINCT c RETURN c.name')) return response('not a json reply');
      if (content.includes('WITH DISTINCT d RETURN d.name')) {
        return response('{"query":"MATCH (y:Character) RETURN y.born","kind":"TABLE"}');
      }
      throw 'plain failure';
    });
    const run = async (statement: string): Promise<EngineRows> => {
      if (statement === 'MATCH (x:Character) RETURN x.born') throw new Error('engine exploded');
      if (statement === 'MATCH (c:Character) RETURN c.born') throw new Error('original refused');
      if (statement === 'MATCH (y:Character) RETURN y.born') return rowsOf([['wrong']]);
      if (statement.includes('WITH DISTINCT')) return rowsOf([['wrong']]);
      return rowsOf([['Alice']]);
    };
    const report = await repairGraph({
      graph: 'nba',
      stage: 'full',
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      sliceReportPath: files.sliceReport,
      run,
      provider,
      expectedFailures: FAIL_COUNTS,
      now: () => '2026-12-30T00:00:00.000Z',
    });
    const byQid = new Map(report.cases.map((one) => [one.qid, one]));
    expect(byQid.get('q1')?.reason).toBe('provider-error');
    expect(byQid.get('q1')?.error).toBe('provider down');
    expect(byQid.get('q2')?.reason).toBe('no-query');
    expect(byQid.get('q3')?.reason).toBe('wrong');
    expect(report.fixed).toBe(0);
    expect(report.fixedBefore).toBe(0);
    expect(byQid.get('q1')?.feedback).toContain('The engine refused the statement: NL2C_E_ENGINE_FAILED');
  });

  it('records a non-Error engine failure on the repair as an engine-error and a non-Error provider rejection', async () => {
    const files = fixture([
      { ...CASES[0]!, statement: 'MATCH (c:Character) RETURN c.born', errorCode: undefined, error: 'documented failure' },
      { ...CASES[1]!, statement: 'MATCH (c:Character) RETURN c.born' },
    ].map((one) => ({ ...one, ...(one.errorCode === undefined ? {} : { errorCode: one.errorCode }) })) as readonly CaseSpec[]);
    // q1 and q2 now share a statement, so both run through the engine failure path.
    const run = async (): Promise<EngineRows> => {
      throw new Error('engine error without a code');
    };
    let call = 0;
    const provider = providerOf(async () => {
      call += 1;
      if (call === 1) throw 'plain provider failure';
      return response('{"query":"MATCH (c:Character) RETURN c.name","kind":"TABLE"}');
    });
    const report = await repairGraph({
      graph: 'nba',
      stage: 'full',
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      sliceReportPath: files.sliceReport,
      run,
      provider,
      expectedFailures: { nba: 2 } as unknown as Readonly<Record<CypherBenchGraph, number>>,
      concurrency: 1,
      now: () => '2026-12-30T00:00:00.000Z',
    });
    const reasons = report.cases.map((one) => one.reason).sort();
    expect(reasons).toEqual(['engine-error', 'provider-error']);
    const providerError = report.cases.find((one) => one.reason === 'provider-error');
    expect(providerError?.error).toBe('plain provider failure');
    expect(report.cases.find((one) => one.qid === 'q1')?.feedback).toContain('documented failure');
    expect(report.cases.find((one) => one.qid === 'q2')?.feedback).toContain('engine error without a code');
  });

  it('records non-Error run rejections in the feedback and the engine-error reason', async () => {
    const files = fixture([{ ...CASES[0]!, errorCode: undefined, error: undefined }]);
    const provider = providerOf(async () => response('{"query":"MATCH (c:Character) RETURN c.name","kind":"TABLE"}'));
    const report = await repairGraph({
      graph: 'nba',
      stage: 'full',
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      sliceReportPath: files.sliceReport,
      run: async () => { throw 'plain engine failure'; },
      provider,
      expectedFailures: { nba: 1 } as unknown as Readonly<Record<CypherBenchGraph, number>>,
      now: () => '2026-12-30T00:00:00.000Z',
    });
    expect(report.cases[0]?.reason).toBe('engine-error');
    expect(report.cases[0]?.error).toBe('plain engine failure');
    expect(report.cases[0]?.feedback).toContain('The engine refused the statement: plain engine failure');
  });

  it('refuses an unpriced model and a cap that the pre-call estimate cannot fit', async () => {
    const files = fixture();
    const base = {
      graph: 'nba' as const,
      stage: 'full' as const,
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      sliceReportPath: files.sliceReport,
      run: standardRun(),
      expectedFailures: FAIL_COUNTS,
    };
    let calls = 0;
    const counting = providerOf(async () => {
      calls += 1;
      return response('{"query":"MATCH (c:Character) RETURN c.name","kind":"TABLE"}');
    }, 'unknown-model');
    await expect(repairGraph({ ...base, provider: counting })).rejects.toThrow('no price on file for model unknown-model');
    expect(calls).toBe(0);
    const cheap = providerOf(async () => {
      calls += 1;
      return response('{"query":"MATCH (c:Character) RETURN c.name","kind":"TABLE"}');
    });
    await expect(repairGraph({ ...base, provider: cheap, capCny: 0.0001 })).rejects.toThrow('exceeds cap');
    expect(calls).toBe(0);
  });

  it('marks the measured cost over cap as a disallowed gate rather than a pre-call refusal', async () => {
    const files = fixture();
    const report = await repairGraph({
      graph: 'nba',
      stage: 'full',
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      sliceReportPath: files.sliceReport,
      run: standardRun(),
      provider: standardProvider({ promptTokens: 1_000_000, completionTokens: 0 }),
      expectedFailures: FAIL_COUNTS,
      capCny: 1,
      now: () => '2026-12-30T00:00:00.000Z',
    });
    expect(report.gate.allowed).toBe(false);
    expect(report.gate.reason).toContain('exceeds cap');
    expect(report.costCny).toBeGreaterThan(1);
  });

  it('requires a cleared slice report before any full-stage call', async () => {
    const files = fixture();
    const base = {
      graph: 'nba' as const,
      stage: 'full' as const,
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      run: standardRun(),
      provider: standardProvider(),
      expectedFailures: FAIL_COUNTS,
    };
    await expect(repairGraph(base)).rejects.toThrow('the full stage requires --slice-report');
    const wrongStage = join(files.dir, 'wrong-stage.json');
    writeFileSync(wrongStage, JSON.stringify({ stage: 'full', verdict: 'cleared', selected: 120, fixed: 23 }));
    await expect(repairGraph({ ...base, sliceReportPath: wrongStage })).rejects.toThrow('is for stage full, not slice');
    const notCleared = join(files.dir, 'not-cleared.json');
    writeFileSync(notCleared, JSON.stringify({ stage: 'slice', verdict: 'not-cleared', selected: 120, fixed: 22 }));
    await expect(repairGraph({ ...base, sliceReportPath: notCleared })).rejects.toThrow('did not clear the slice gate');
    const wrongCount = join(files.dir, 'wrong-count.json');
    writeFileSync(wrongCount, JSON.stringify({ stage: 'slice', verdict: 'cleared', selected: 119, fixed: 23 }));
    await expect(repairGraph({ ...base, sliceReportPath: wrongCount })).rejects.toThrow('selected 119 failures, expected 120');
    const lowFixed = join(files.dir, 'low-fixed.json');
    writeFileSync(lowFixed, JSON.stringify({ stage: 'slice', verdict: 'cleared', selected: 120, fixed: 22 }));
    await expect(repairGraph({ ...base, sliceReportPath: lowFixed })).rejects.toThrow('fixed 22 failures, below 23');
    const missingFixed = join(files.dir, 'missing-fixed.json');
    writeFileSync(missingFixed, JSON.stringify({ stage: 'slice', verdict: 'cleared', selected: 120 }));
    await expect(repairGraph({ ...base, sliceReportPath: missingFixed })).rejects.toThrow('fixed undefined failures, below 23');
    await expect(repairGraph({ ...base, sliceReportPath: join(files.dir, 'missing.json') })).rejects.toThrow('slice report not found');
    const badJson = join(files.dir, 'bad.json');
    writeFileSync(badJson, 'not json');
    await expect(repairGraph({ ...base, sliceReportPath: badJson })).rejects.toThrow('is not JSON');
    const badShape = join(files.dir, 'bad-shape.json');
    writeFileSync(badShape, '[]');
    await expect(repairGraph({ ...base, sliceReportPath: badShape })).rejects.toThrow('is not an object');
  });

  it('refuses a graph with no frozen count, a mismatched shard, and a failure-count drift', async () => {
    const files = fixture();
    const base = {
      stage: 'full' as const,
      baselinePath: files.baseline,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      sliceReportPath: files.sliceReport,
      run: standardRun(),
      provider: standardProvider(),
    };
    await expect(repairGraph({ ...base, graph: 'bogus' as CypherBenchGraph })).rejects.toThrow('no frozen failure count');
    const movieShard = join(files.dir, 'movie-shard.json');
    writeFileSync(movieShard, JSON.stringify({
      graph: 'movie',
      arm: 'llm-link-exemplar-mask-resolve-retry-arrow',
      details: [],
    }));
    await expect(repairGraph({
      ...base,
      baselinePath: movieShard,
      graph: 'nba',
      expectedFailures: FAIL_COUNTS,
    })).rejects.toThrow('shard is for movie, not nba');
    await expect(repairGraph({
      ...base,
      graph: 'nba',
      expectedFailures: { nba: 99 } as unknown as Readonly<Record<CypherBenchGraph, number>>,
    })).rejects.toThrow('clause replay finds 4 post-clause failures, the frozen count is 99');
  });
});

function reportOf(over: Partial<RepairGraphReport>): RepairGraphReport {
  return {
    graph: 'nba',
    stage: 'full',
    mechanism: MECHANISM_ID,
    arm: ARM,
    model: 'deepseek-chat',
    provider: 'test',
    generatedAt: '2026-12-30T00:00:00.000Z',
    protocol: { temperature: 0, maxTokens: 1024, maxPreviewRows: MAX_PREVIEW_ROWS, fullBarFixes: FULL_BAR_FIXES, sliceMinFixes: SLICE_MIN_FIXES },
    replay: { before: { passed: 1, total: 4 }, after: { passed: FULL_BASELINE, total: FULL_TOTAL }, gained: 0, lost: 0 },
    expectedFailures: 4,
    actualFailures: 4,
    repairableFailures: 4,
    selected: 4,
    fixed: 0,
    fixedBefore: 0,
    tokens: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
    costCny: 0,
    estimateCny: 0,
    capCny: 1,
    gate: { allowed: true },
    cases: [] as readonly RepairCase[],
    ...over,
  };
}

describe('mergeRepairReports — the registered slice and full verdicts', () => {
  it('clears a slice at 120 selected, 23 fixed and a cost inside the cap', () => {
    const merged = mergeRepairReports([reportOf({
      stage: 'slice',
      selected: 120,
      fixed: 23,
      costCny: 1.2345,
      replay: { before: { passed: 0, total: 120 }, after: { passed: 0, total: 120 }, gained: 0, lost: 0 },
    })]);
    expect(merged.verdict).toBe('cleared');
    expect(merged.reasons).toEqual([]);
    expect(merged.selected).toBe(120);
    expect(merged.fixed).toBe(23);
    expect(merged.accuracy).toBe(19.1667);
    expect(merged.costCny).toBe(1.2345);
    expect(merged.perGraph.nba).toEqual({ selected: 120, fixed: 23, failures: 4 });
  });

  it('refuses a slice below the count or fix gate and reports every reason', () => {
    const low = mergeRepairReports([reportOf({
      stage: 'slice',
      selected: 119,
      fixed: 22,
      costCny: 5,
      gate: { allowed: false, reason: 'over' },
      replay: { before: { passed: 0, total: 120 }, after: { passed: 0, total: 120 }, gained: 0, lost: 0 },
    })]);
    expect(low.verdict).toBe('not-cleared');
    expect(low.reasons).toEqual(expect.arrayContaining([
      'total cost ¥5.00 exceeds the ¥3.00 stage cap',
      'at least one graph report did not allow its measured cost',
      'slice selected 119 failures, expected 120',
      'fixed 22 of 119 failures, below the 23-fix slice gate',
    ]));
    expect(low.reasons).toHaveLength(4);
  });

  it('refuses a slice or full report set whose cost is unpriced', () => {
    const unpriced = mergeRepairReports([reportOf({
      stage: 'slice',
      selected: 120,
      fixed: 23,
      costCny: null,
      replay: { before: { passed: 0, total: 120 }, after: { passed: 0, total: 120 }, gained: 0, lost: 0 },
    })]);
    expect(unpriced.costCny).toBeNull();
    expect(unpriced.verdict).toBe('not-cleared');
    expect(unpriced.reasons).toContain('cost is unpriced, so the stage cap cannot be checked');
  });

  it('clears the full stage only at 2,078 correct over 2,348', () => {
    const cleared = mergeRepairReports([reportOf({ fixed: 61, costCny: 7.9999 })]);
    expect(cleared.verdict).toBe('cleared');
    expect(cleared.total).toBe(FULL_TOTAL);
    expect(cleared.baselinePassed).toBe(FULL_BASELINE);
    expect(cleared.accuracy).toBe(88.5009);
    expect(cleared.sotaAccuracy).toBe(88.5);
    expect(cleared.fullBarFixes).toBe(61);
    expect(cleared.sliceMinFixes).toBe(23);
    expect(cleared.reasons).toEqual([]);
  });

  it('does not support the full stage below 61 fixes or on the wrong denominator', () => {
    const short = mergeRepairReports([reportOf({ fixed: 60 })]);
    expect(short.verdict).toBe('not-supported');
    expect(short.accuracy).toBe(88.4583);
    expect(short.reasons).toEqual(['repaired total 2077/2348 is below 2078 (88.50%)']);
    const wrongN = mergeRepairReports([reportOf({
      fixed: 61,
      replay: { before: { passed: 0, total: 4 }, after: { passed: 2017, total: 2347 }, gained: 0, lost: 0 },
    })]);
    expect(wrongN.verdict).toBe('not-supported');
    expect(wrongN.reasons[0]).toBe('full denominator is 2347, expected 2348');
  });

  it('reports a zero denominator as zero accuracy without dividing by zero', () => {
    const zero = mergeRepairReports([reportOf({
      stage: 'slice',
      selected: 120,
      fixed: 23,
      costCny: 0,
      replay: { before: { passed: 0, total: 0 }, after: { passed: 0, total: 0 }, gained: 0, lost: 0 },
    })]);
    expect(zero.accuracy).toBe(0);
    expect(zero.verdict).toBe('cleared');
  });

  it('sums costs over four decimals and rejects empty, duplicated or mixed reports', () => {
    const merged = mergeRepairReports([
      reportOf({ graph: 'nba', costCny: 1.23456 }),
      reportOf({ graph: 'movie', costCny: 2.34564 }),
    ]);
    expect(merged.costCny).toBe(3.5802);
    expect(merged.graphs).toEqual(['movie', 'nba']);
    expect(() => mergeRepairReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeRepairReports([reportOf({ graph: 'nba' }), reportOf({ graph: 'nba' })])).toThrow('two reports for one graph');
    expect(() => mergeRepairReports([reportOf({ graph: 'nba' }), reportOf({ graph: 'movie', stage: 'slice' })])).toThrow('cannot mix slice and full stages');
  });
});

describe('parseArgs — every flag, default and refusal', () => {
  it('parses a graph run and defaults the output and concurrency', () => {
    expect(parseArgs([
      '--stage', 'full',
      '--graph', 'nba',
      '--baseline', 'b.json',
      '--corpus', 'c.json',
      '--schema', 's.json',
      '--kg', '/tmp/kg.json',
    ])).toEqual({
      kind: 'graph',
      graph: 'nba',
      stage: 'full',
      baseline: 'b.json',
      corpus: 'c.json',
      schema: 's.json',
      out: 'eval/out/repair-report.json',
      concurrency: 4,
    });
    expect(parseArgs([
      '--stage', 'slice', '--graph', 'movie', '--baseline', 'b', '--corpus', 'c', '--schema', 's',
      '--out', 'x.json', '--concurrency', '7', '--cap', '2.5', '--slice-report', 'slice.json',
    ])).toEqual({
      kind: 'graph',
      graph: 'movie',
      stage: 'slice',
      baseline: 'b',
      corpus: 'c',
      schema: 's',
      out: 'x.json',
      concurrency: 7,
      capCny: 2.5,
      sliceReportPath: 'slice.json',
    });
  });

  it('parses a merge run with a comma list', () => {
    expect(parseArgs(['--stage', 'slice', '--merge', 'a.json,b.json', '--out', 'merged.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      stage: 'slice',
      out: 'merged.json',
    });
  });

  it('refuses every missing or malformed flag', () => {
    expect(() => parseArgs([])).toThrow('--stage is required');
    expect(() => parseArgs(['--stage', 'bogus'])).toThrow('--stage is required');
    expect(() => parseArgs(['--stage'])).toThrow('--stage needs a value');
    expect(() => parseArgs(['--stage', '--graph', 'nba'])).toThrow('--stage needs a value');
    expect(() => parseArgs(['--stage', 'full'])).toThrow('--graph is required');
    expect(() => parseArgs(['--stage', 'full', '--graph', 'bogus'])).toThrow('--graph must be one of');
    expect(() => parseArgs(['--stage', 'full', '--graph', 'nba'])).toThrow('--baseline, --corpus and --schema are required');
    expect(() => parseArgs(['--stage', 'full', '--merge', ''])).toThrow('--merge needs at least one path');
    expect(() => parseArgs(['--stage', 'full', '--concurrency', '0'])).toThrow('--concurrency must be a positive integer');
    expect(() => parseArgs(['--stage', 'full', '--concurrency', 'x'])).toThrow('--concurrency must be a positive integer');
    expect(() => parseArgs(['--stage', 'full', '--cap', '0'])).toThrow('--cap must be a positive yuan amount');
    expect(() => parseArgs(['--stage', 'full', '--cap', 'nan'])).toThrow('--cap must be a positive yuan amount');
    expect(() => parseArgs(['--stage', 'full', '--unknown'])).toThrow('unrecognized argument: --unknown');
  });
});

describe('runCli and main — merge output, graph dispatch and exit codes', () => {
  it('writes a merged report under a fresh directory and logs the projection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-cli-'));
    const first = join(dir, 'first.json');
    const second = join(dir, 'second.json');
    const out = join(dir, 'nested', 'merged.json');
    writeFileSync(first, JSON.stringify(reportOf({
      graph: 'nba', stage: 'slice', selected: 60, fixed: 10, costCny: 0.5,
      replay: { before: { passed: 0, total: 60 }, after: { passed: 0, total: 60 }, gained: 0, lost: 0 },
    })));
    writeFileSync(second, JSON.stringify(reportOf({
      graph: 'movie', stage: 'slice', selected: 60, fixed: 13, costCny: 0.5,
      replay: { before: { passed: 0, total: 60 }, after: { passed: 0, total: 60 }, gained: 0, lost: 0 },
    })));
    const logs: string[] = [];
    const code = await main(['--stage', 'slice', '--merge', `${first},${second}`, '--out', out], { log: (line) => logs.push(line) });
    expect(code).toBe(0);
    expect(logs[0]).toContain('slice: fixed 23/120');
    expect(logs[0]).toContain('verdict cleared');
    expect(JSON.parse(readFileSync(out, 'utf8')).verdict).toBe('cleared');
  });

  it('runs a graph stage with injected store and provider', async () => {
    const files = fixture();
    const out = join(files.dir, 'nested', 'report.json');
    const logs: string[] = [];
    const code = await runCli([
      '--stage', 'full', '--graph', 'nba',
      '--baseline', files.baseline, '--corpus', files.corpus, '--schema', files.schema,
      '--slice-report', files.sliceReport,
      '--out', out, '--concurrency', '1',
    ], {
      run: standardRun(),
      provider: standardProvider({ promptTokens: 10, completionTokens: 2 }),
      log: (line) => logs.push(line),
      expectedFailures: FAIL_COUNTS,
      now: () => '2026-12-30T00:00:00.000Z',
    });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as RepairGraphReport;
    expect(written.graph).toBe('nba');
    expect(written.fixed).toBe(3);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('runs a slice stage without requiring a slice report', async () => {
    const files = fixture();
    const out = join(files.dir, 'slice-out.json');
    const code = await runCli([
      '--stage', 'slice', '--graph', 'nba',
      '--baseline', files.baseline, '--corpus', files.corpus, '--schema', files.schema,
      '--out', out,
    ], {
      run: standardRun(),
      provider: standardProvider({ promptTokens: 10, completionTokens: 2 }),
      log: () => undefined,
      expectedFailures: FAIL_COUNTS,
    });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as RepairGraphReport;
    expect(written.stage).toBe('slice');
    expect(written.selected).toBe(4);
    expect(written.fixed).toBe(3);
  });

  it('returns 3 when the measured cost exceeds the cap', async () => {
    const files = fixture();
    const out = join(files.dir, 'over.json');
    const code = await runCli([
      '--stage', 'full', '--graph', 'nba',
      '--baseline', files.baseline, '--corpus', files.corpus, '--schema', files.schema,
      '--slice-report', files.sliceReport,
      '--out', out, '--cap', '1',
    ], {
      run: standardRun(),
      provider: standardProvider({ promptTokens: 1_000_000, completionTokens: 0 }),
      log: () => undefined,
      expectedFailures: FAIL_COUNTS,
    });
    expect(code).toBe(3);
    expect(JSON.parse(readFileSync(out, 'utf8')).gate.allowed).toBe(false);
  });

  it('uses an opened store and closes it when the provider cannot be built from the environment', async () => {
    const files = fixture();
    let closed = false;
    await expect(runCli([
      '--stage', 'full', '--graph', 'nba',
      '--baseline', files.baseline, '--corpus', files.corpus, '--schema', files.schema,
    ], {
      env: {},
      log: () => undefined,
      expectedFailures: FAIL_COUNTS,
      openStore: async () => ({
        run: standardRun(),
        close: async () => { closed = true; },
      }),
    })).rejects.toThrow('DEEPSEEK_API_KEY');
    expect(closed).toBe(true);
  });

  it('uses the default logger for merge and for an opened store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-cli-default-'));
    const single = join(dir, 'one.json');
    const out = join(dir, 'merged.json');
    writeFileSync(single, JSON.stringify(reportOf({
      stage: 'slice', selected: 120, fixed: 23, costCny: 1,
      replay: { before: { passed: 0, total: 120 }, after: { passed: 0, total: 120 }, gained: 0, lost: 0 },
    })));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCli(['--stage', 'slice', '--merge', single, '--out', out]);
      const cases = Array.from({ length: 10 }, (_, index) => ({
        qid: `m${String(index)}`,
        question: 'Which names?',
        gold: NAME_GOLD,
        answer: [['Bob']],
        outcome: 'failed',
      }));
      const files = fixture(cases);
      const reportOut = join(files.dir, 'report.json');
      const code = await runCli([
        '--stage', 'full', '--graph', 'nba',
        '--baseline', files.baseline, '--corpus', files.corpus, '--schema', files.schema,
        '--slice-report', files.sliceReport,
        '--out', reportOut,
      ], {
        openStore: async (_argv, _env, log) => {
          log('opened fake store');
          return {
            run: async () => { throw new Error('not called'); },
            close: async () => undefined,
          };
        },
        provider: providerOf(async () => { throw new Error('not called'); }),
      });
      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(reportOut, 'utf8')).fixed).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('checks a merged slice report in --check-slice mode before a full dispatch', async () => {
    const files = fixture();
    const logs: string[] = [];
    expect(requireClearedSliceReport(files.sliceReport).fixed).toBe(23);
    expect(await runCli(['--check-slice', files.sliceReport], { log: (line) => logs.push(line) })).toBe(0);
    expect(logs[0]).toContain('slice report cleared');
    const notCleared = join(files.dir, 'not-cleared-check.json');
    writeFileSync(notCleared, JSON.stringify({ stage: 'slice', verdict: 'not-cleared', selected: 120, fixed: 3 }));
    await expect(runCli(['--check-slice', notCleared], { log: () => undefined })).rejects.toThrow('did not clear');
    await expect(runCli(['--check-slice'], { log: () => undefined })).rejects.toThrow('takes exactly one report path');
    await expect(runCli(['--check-slice', '--extra'], { log: () => undefined })).rejects.toThrow('takes exactly one report path');
    await expect(runCli(['--check-slice', files.sliceReport, 'extra'], { log: () => undefined })).rejects.toThrow('takes exactly one report path');
  });

  it('refuses a graph run without a store and exposes the error through main', async () => {
    const files = fixture();
    await expect(runCli([
      '--stage', 'full', '--graph', 'nba',
      '--baseline', files.baseline, '--corpus', files.corpus, '--schema', files.schema,
    ], { env: {}, log: () => undefined })).rejects.toBeInstanceOf(RepairError);
    await expect(main(['--stage', 'bogus'], { log: () => undefined })).rejects.toThrow('--stage is required');
  });
});
