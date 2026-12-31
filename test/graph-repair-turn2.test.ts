import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import {
  ARM,
  DEFAULT_OUT,
  FROZEN_RUN,
  FULL_MIN_FIXES,
  MECHANISM_ID,
  RESIDUAL_ACTIONABLE,
  RESIDUAL_ACTIONABLE_TOTAL,
  ROUND1_BASELINE_PASSED,
  ROUND1_FIXED,
  ROUND1_FIXED_BY_GRAPH,
  ROUND1_PASSED,
  ROUND1_PASSED_BY_GRAPH,
  ROUND1_RUN,
  SAFETY_MULTIPLE,
  SLICE_MIN_FIXES,
  SLICE_QUOTA,
  SLICE_SIZE,
  STAGE_CAPS_CNY,
  TOTAL,
  loadRound1Report,
  main,
  mergeTurn2Reports,
  parseArgs,
  requireClearedTurn2SliceReport,
  residualPlan,
  round2Graph,
  runCli,
  selectTurn2Failures,
  stageCapFor,
} from '../eval/graph/repair-turn2.js';
import type { Round1Report } from '../eval/graph/repair-turn2.js';
import { RepairError, selectionRank } from '../eval/graph/repair-arm.js';
import type { RepairFailure, RepairGraphReport } from '../eval/graph/repair-arm.js';
import type { CypherBenchGraph } from '../eval/graph/cypherbench.js';
import type { EngineRows } from '../eval/graph/fidelity.js';

const GRAPH = 'flight_accident' as const;
const SCHEMA = JSON.stringify({
  name: 'flight_accident',
  entities: [{ label: 'Entity', properties: { name: 'str' } }],
  relations: [],
});
const ANSWER = JSON.stringify([['Bob']]);

const FAILURES = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'] as const;
const FIXED = ['fx1', 'fx2', 'fx3', 'fx4'] as const;

function corpusJson(qids: readonly string[]): string {
  return JSON.stringify(qids.map((qid) => ({
    qid,
    graph: GRAPH,
    gold_cypher: 'MATCH (e:Entity) RETURN e.name',
    nl_question: `question ${qid}`,
    answer_json: ANSWER,
  })));
}

interface Round1Spec {
  readonly graph?: string;
  readonly stage?: string;
  readonly fixed?: number;
  readonly passedBefore?: number;
  readonly total?: number;
  readonly cases?: readonly Record<string, unknown>[];
}

function round1Json(spec: Round1Spec = {}): string {
  const cases: Record<string, unknown>[] = [
    ...FIXED.map((qid) => ({ qid, fixed: true, reason: 'fixed', repaired: `FIXED ${qid}` })),
    { qid: 'f1', fixed: false, reason: 'wrong', repaired: 'PREV f1' },
    { qid: 'f2', fixed: false, reason: 'wrong', statement: 'PREV f2' },
    { qid: 'f3', fixed: false, reason: 'engine-error', repaired: 'PREV f3' },
    { qid: 'f4', fixed: false, reason: 'no-query', statement: 'PREV f4' },
    { qid: 'f5', fixed: false, reason: 'wrong', repaired: 'PREV f5' },
    { qid: 'f6', fixed: false, reason: 'wrong', statement: 'PREV f6' },
    { qid: 'f7', fixed: false, reason: 'wrong', repaired: 'PREV f7' },
    { qid: 'x1', fixed: false, reason: 'unrepairable' },
    { qid: 'x2', fixed: false, reason: 'wrong' },
  ];
  return JSON.stringify({
    graph: spec.graph ?? GRAPH,
    stage: spec.stage ?? 'full',
    fixed: spec.fixed ?? 4,
    replay: { after: { passed: spec.passedBefore ?? 178, total: spec.total ?? 193 } },
    cases: spec.cases ?? cases,
  });
}

interface Fixture {
  readonly dir: string;
  readonly round1: string;
  readonly corpus: string;
  readonly schema: string;
  readonly sliceReport: string;
}

function fixture(options: { readonly round1?: Round1Spec; readonly qids?: readonly string[] } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'repair-turn2-'));
  const round1 = join(dir, 'repair-flight_accident.json');
  const corpus = join(dir, 'test.json');
  const schema = join(dir, 'flight_accident_schema.json');
  writeFileSync(round1, round1Json(options.round1));
  writeFileSync(corpus, corpusJson(options.qids ?? [...FAILURES, 'x2']));
  writeFileSync(schema, SCHEMA);
  const sliceReport = join(dir, 'repair-slice-merged.json');
  writeFileSync(sliceReport, JSON.stringify({
    stage: 'slice',
    verdict: 'cleared',
    selected: SLICE_SIZE,
    fixed: SLICE_MIN_FIXES,
    costCny: 0.5,
  }));
  return { dir, round1, corpus, schema, sliceReport };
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

function qidOf(content: string): string {
  const match = /^Question: question (f\d+)$/m.exec(content);
  if (match === null) throw new Error(`no question in prompt: ${content}`);
  return match[1] as string;
}

function standardRun(seen?: string[]): (statement: string) => Promise<EngineRows> {
  const ok = rowsOf([['Bob']]);
  const wrong = rowsOf([['Wrong']]);
  return async (statement: string) => {
    seen?.push(statement);
    if (statement === 'PREV f1') throw new Error('bad previous query');
    if (statement === 'PREV f2') throw 'plain previous failure';
    if (statement.startsWith('PREV ')) return rowsOf([]);
    if (statement === 'FIX f5') return wrong;
    if (statement === 'FIX f6') throw new Error('neo4j blew up');
    if (statement === 'FIX f7') throw 'plain engine failure';
    if (statement.startsWith('FIX ')) return ok;
    throw new Error(`unexpected statement: ${statement}`);
  };
}

function standardProvider(): LlmProvider {
  return providerOf(async (request) => {
    const qid = qidOf(request.messages[0]!.content as string);
    switch (qid) {
      case 'f1':
        return response(JSON.stringify({ query: 'FIX f1', kind: 'TABLE' }), { promptTokens: 100, completionTokens: 10, cachedPromptTokens: 5 });
      case 'f2':
        throw new Error('deepseek is down');
      case 'f3':
        throw 'plain provider failure';
      case 'f4':
        return response('not json at all');
      case 'f5':
        return response(JSON.stringify({ query: 'FIX f5', kind: 'TABLE' }), { promptTokens: 100, completionTokens: 10 });
      case 'f6':
        return response(JSON.stringify({ query: 'FIX f6', kind: 'TABLE' }));
      default:
        return response(JSON.stringify({ query: `FIX ${qid}`, kind: 'TABLE' }));
    }
  });
}

function graphReport(overrides: Record<string, unknown> = {}): RepairGraphReport {
  return {
    graph: GRAPH,
    stage: 'full',
    mechanism: MECHANISM_ID,
    arm: ARM,
    model: 'deepseek-chat',
    provider: 'test-provider',
    generatedAt: '2026-12-31T00:00:00.000Z',
    protocol: {
      temperature: 0,
      maxTokens: 1024,
      maxPreviewRows: 3,
      fullBarFixes: FULL_MIN_FIXES,
      sliceMinFixes: SLICE_MIN_FIXES,
    },
    replay: { before: { passed: 2109, total: 2348 }, after: { passed: 2109, total: 2348 }, gained: 0, lost: 0 },
    expectedFailures: 7,
    actualFailures: 7,
    repairableFailures: 7,
    selected: 7,
    fixed: 0,
    fixedBefore: 0,
    tokens: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
    costCny: 0,
    estimateCny: 0,
    capCny: 1,
    gate: { allowed: true },
    cases: [],
    ...overrides,
  } as RepairGraphReport;
}

describe('registration — frozen invariants and bars', () => {
  it('keeps the round-1 invariants and slice quotas internally consistent', () => {
    expect(FROZEN_RUN).toBe(49479122908);
    expect(ROUND1_RUN).toBe(52867135611);
    expect(TOTAL).toBe(2348);
    expect(ROUND1_BASELINE_PASSED).toBe(2017);
    expect(ROUND1_FIXED).toBe(92);
    expect(ROUND1_PASSED).toBe(2109);
    expect(RESIDUAL_ACTIONABLE_TOTAL).toBe(237);
    expect(Object.values(ROUND1_FIXED_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(ROUND1_FIXED);
    expect(Object.values(ROUND1_PASSED_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(ROUND1_PASSED);
    expect(Object.values(RESIDUAL_ACTIONABLE).reduce((sum, value) => sum + value, 0)).toBe(RESIDUAL_ACTIONABLE_TOTAL);
    expect(Object.values(SLICE_QUOTA).reduce((sum, value) => sum + value, 0)).toBe(SLICE_SIZE);
    expect(FULL_MIN_FIXES).toBe(24);
    expect(SLICE_MIN_FIXES).toBe(13);
    expect(STAGE_CAPS_CNY).toEqual({ slice: 1, full: 2 });
    expect(SAFETY_MULTIPLE).toBe(1.5);
    expect(DEFAULT_OUT).toBe('eval/out/repair-turn2-report.json');
  });

  it('allocates every stage cap across the seven graphs without exceeding it', () => {
    for (const graph of Object.keys(RESIDUAL_ACTIONABLE) as CypherBenchGraph[]) {
      expect(stageCapFor(graph, 'slice')).toBeGreaterThan(0);
      expect(stageCapFor(graph, 'full')).toBeGreaterThan(0);
    }
    expect(stageCapFor('flight_accident', 'slice')).toBe(0.025);
    expect(stageCapFor('flight_accident', 'full')).toBe(0.059);
    const sliceSum = Object.keys(SLICE_QUOTA)
      .map((graph) => stageCapFor(graph as CypherBenchGraph, 'slice'))
      .reduce((sum, value) => sum + value, 0);
    const fullSum = Object.keys(RESIDUAL_ACTIONABLE)
      .map((graph) => stageCapFor(graph as CypherBenchGraph, 'full'))
      .reduce((sum, value) => sum + value, 0);
    expect(sliceSum).toBeLessThanOrEqual(1);
    expect(fullSum).toBeLessThanOrEqual(2);
  });
});

describe('loadRound1Report — reads a full-stage shard or refuses by name', () => {
  it('reads the failure cases with repaired or statement fields', () => {
    const files = fixture();
    const loaded = loadRound1Report(files.round1);
    expect(loaded.graph).toBe(GRAPH);
    expect(loaded.fixed).toBe(4);
    expect(loaded.passedBefore).toBe(178);
    expect(loaded.total).toBe(193);
    const byQid = new Map(loaded.cases.map((item) => [item.qid, item]));
    expect(byQid.get('f1')).toEqual({ qid: 'f1', fixed: false, reason: 'wrong', repaired: 'PREV f1' });
    expect(byQid.get('f2')).toEqual({ qid: 'f2', fixed: false, reason: 'wrong', statement: 'PREV f2' });
    expect(byQid.get('fx1')).toEqual({ qid: 'fx1', fixed: true, reason: 'fixed', repaired: 'FIXED fx1' });
    expect(byQid.get('x1')).toEqual({ qid: 'x1', fixed: false, reason: 'unrepairable' });
  });

  it('refuses missing, malformed and wrongly shaped reports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-turn2-load-'));
    const write = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, body);
      return path;
    };
    expect(() => loadRound1Report(join(dir, 'missing.json'))).toThrow('not JSON');
    expect(() => loadRound1Report(write('array.json', '[]'))).toThrow('expected an object');
    expect(() => loadRound1Report(write('graph.json', JSON.stringify({ graph: 1, stage: 'full' })))).toThrow('expected a full-stage graph report');
    expect(() => loadRound1Report(write('stage.json', JSON.stringify({ graph: 'nba', stage: 'slice' })))).toThrow('expected a full-stage graph report');
    expect(() => loadRound1Report(write('unknown.json', JSON.stringify({ graph: 'bogus', stage: 'full' })))).toThrow('unknown graph bogus');
    expect(() => loadRound1Report(write('replay.json', JSON.stringify({ graph: 'nba', stage: 'full', replay: [] })))).toThrow('replay: expected an object');
    expect(() =>
      loadRound1Report(write('after.json', JSON.stringify({ graph: 'nba', stage: 'full', replay: {}, fixed: 1 }))),
    ).toThrow('replay.after: expected an object');
    expect(() =>
      loadRound1Report(write('numbers.json', JSON.stringify({ graph: 'nba', stage: 'full', replay: { after: { passed: 'x', total: 1 } }, fixed: 1 }))),
    ).toThrow('replay.after.passed, replay.after.total and fixed must be numbers');
    expect(() =>
      loadRound1Report(write('total.json', JSON.stringify({ graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 'x' } }, fixed: 1 }))),
    ).toThrow('must be numbers');
    expect(() =>
      loadRound1Report(write('fixed.json', JSON.stringify({ graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 'x' }))),
    ).toThrow('must be numbers');
    expect(() =>
      loadRound1Report(write('cases.json', JSON.stringify({ graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 1, cases: {} }))),
    ).toThrow('cases must be a list');
    expect(() =>
      loadRound1Report(write('case.json', JSON.stringify({ graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 1, cases: [1] }))),
    ).toThrow('cases[0]: expected an object');
    expect(() =>
      loadRound1Report(write('qid.json', JSON.stringify({
        graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 1,
        cases: [{ qid: 1, fixed: false, reason: 'wrong' }],
      }))),
    ).toThrow('needs qid, fixed and reason');
    expect(() =>
      loadRound1Report(write('fixedtype.json', JSON.stringify({
        graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 1,
        cases: [{ qid: 'q', fixed: 'no', reason: 'wrong' }],
      }))),
    ).toThrow('needs qid, fixed and reason');
    expect(() =>
      loadRound1Report(write('reason.json', JSON.stringify({
        graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 1,
        cases: [{ qid: 'q', fixed: false, reason: 1 }],
      }))),
    ).toThrow('needs qid, fixed and reason');
    expect(() =>
      loadRound1Report(write('repaired.json', JSON.stringify({
        graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 1,
        cases: [{ qid: 'q', fixed: false, reason: 'wrong', repaired: 1 }],
      }))),
    ).toThrow('repaired must be a string when present');
    expect(() =>
      loadRound1Report(write('statement.json', JSON.stringify({
        graph: 'nba', stage: 'full', replay: { after: { passed: 1, total: 1 } }, fixed: 1,
        cases: [{ qid: 'q', fixed: false, reason: 'wrong', statement: 1 }],
      }))),
    ).toThrow('statement must be a string when present');
  });
});

describe('residualPlan — rebuilds the actionable residual from round 1 and the corpus', () => {
  const files = fixture();
  const corpusText = readFileSync(files.corpus, 'utf8');
  const report = loadRound1Report(files.round1);

  it('returns one actionable failure per residual question with its previous statement', () => {
    const plan = residualPlan({ graph: GRAPH, corpusText, round1: report });
    expect(plan.graph).toBe(GRAPH);
    expect(plan.round1Passed).toBe(182);
    expect(plan.total).toBe(193);
    expect(plan.failures).toHaveLength(7);
    expect(plan.failures.map((item) => item.qid)).toEqual([...FAILURES]);
    expect(plan.failures.every((item) => item.question === `question ${item.qid}`)).toBe(true);
    expect(plan.failures.every((item) => item.answer[0]?.[0] === 'Bob')).toBe(true);
    expect(plan.failures.find((item) => item.qid === 'f1')?.statement).toBe('PREV f1');
    expect(plan.failures.find((item) => item.qid === 'f2')?.statement).toBe('PREV f2');
  });

  it('refuses a report for another graph or with drifted frozen invariants', () => {
    expect(() => residualPlan({ graph: 'nba', corpusText, round1: report })).toThrow('round-1 report is for flight_accident, not nba');
    const inconsistent: Round1Report = { ...report, fixed: 5 };
    expect(() => residualPlan({ graph: GRAPH, corpusText, round1: inconsistent })).toThrow('says 5 fixed but cases hold 4');
    const noneFixed: Round1Report = {
      ...report,
      fixed: 0,
      cases: report.cases.map((item) => ({ ...item, fixed: false, reason: 'wrong' })),
    };
    expect(() => residualPlan({ graph: GRAPH, corpusText, round1: noneFixed })).toThrow('round-1 fixed 0, the frozen count is 4');
    const wrongPassed: Round1Report = { ...report, passedBefore: 999 };
    expect(() => residualPlan({ graph: GRAPH, corpusText, round1: wrongPassed })).toThrow('round-1 passed 1003, the frozen count is 182');
  });

  it('refuses a residual question missing from the corpus or the wrong actionable count', () => {
    const missing = fixture({ qids: FAILURES.filter((qid) => qid !== 'f3') });
    const missingReport = loadRound1Report(missing.round1);
    expect(() => residualPlan({
      graph: GRAPH,
      corpusText: readFileSync(missing.corpus, 'utf8'),
      round1: missingReport,
    })).toThrow('round-1 failure f3 is not in the corpus');
    const fewer: Round1Report = {
      ...report,
      cases: report.cases.map((item) => (item.qid === 'f2' ? { ...item, reason: 'unrepairable' } : item)),
    };
    expect(() => residualPlan({ graph: GRAPH, corpusText, round1: fewer })).toThrow('yields 6 actionable residual failures, expected 7');
  });

  it('skips failures whose previous statement is empty', () => {
    const extra: Round1Report = {
      ...report,
      cases: [...report.cases, { qid: 'f1', fixed: false, reason: 'wrong', repaired: '   ' }],
    };
    const plan = residualPlan({ graph: GRAPH, corpusText, round1: extra });
    expect(plan.failures).toHaveLength(7);
  });
});

describe('selection and slice — deterministic order, quotas and ties', () => {
  const failures = FAILURES.map((qid) => ({
    qid,
    graph: GRAPH,
    question: `question ${qid}`,
    answer: [['Bob']],
    gold: 'MATCH (e:Entity) RETURN e.name',
    statement: `PREV ${qid}`,
    outcome: 'failed',
  })) as readonly RepairFailure[];

  it('orders by the stable rank and selects the registered quota or the whole list', () => {
    const expected = [...FAILURES].sort((left, right) => selectionRank(GRAPH, left).localeCompare(selectionRank(GRAPH, right)));
    expect(selectTurn2Failures(GRAPH, failures, 'full').map((item) => item.qid)).toEqual(expected);
    const reversed = [...failures].reverse();
    expect(selectTurn2Failures(GRAPH, failures, 'slice').map((item) => item.qid))
      .toEqual(expected.slice(0, SLICE_QUOTA[GRAPH]));
    expect(selectTurn2Failures(GRAPH, reversed, 'slice').map((item) => item.qid))
      .toEqual(expected.slice(0, SLICE_QUOTA[GRAPH]));
  });

  it('breaks rank ties by qid and refuses an unknown graph on slice', () => {
    const duplicate = [failures[0]!, failures[0]!];
    expect(selectTurn2Failures(GRAPH, duplicate, 'full').map((item) => item.qid)).toEqual(['f1', 'f1']);
    expect(() => selectTurn2Failures('bogus' as CypherBenchGraph, failures, 'slice')).toThrow('no slice quota for graph bogus');
  });
});

describe('round2Graph — gates before calls and judges every repair outcome', () => {
  it('runs the full residual and transcripts every failure shape', async () => {
    const files = fixture();
    const out: string[] = [];
    const seen: string[] = [];
    const report = await round2Graph({
      graph: GRAPH,
      stage: 'full',
      round1Path: files.round1,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      run: standardRun(seen),
      provider: standardProvider(),
      sliceReportPath: files.sliceReport,
      concurrency: 2,
      now: () => '2026-12-31T00:00:00.000Z',
      log: (line) => out.push(line),
    });
    expect(report.graph).toBe(GRAPH);
    expect(report.stage).toBe('full');
    expect(report.mechanism).toBe(MECHANISM_ID);
    expect(report.arm).toBe(ARM);
    expect(report.model).toBe('deepseek-chat');
    expect(report.provider).toBe('test-provider');
    expect(report.generatedAt).toBe('2026-12-31T00:00:00.000Z');
    expect(report.protocol).toEqual({
      temperature: 0,
      maxTokens: 1024,
      maxPreviewRows: 3,
      fullBarFixes: FULL_MIN_FIXES,
      sliceMinFixes: SLICE_MIN_FIXES,
    });
    expect(report.replay).toEqual({
      before: { passed: 182, total: 193 },
      after: { passed: 182, total: 193 },
      gained: 0,
      lost: 0,
    });
    expect(report.expectedFailures).toBe(7);
    expect(report.actualFailures).toBe(7);
    expect(report.repairableFailures).toBe(7);
    expect(report.selected).toBe(7);
    expect(report.fixed).toBe(1);
    expect(report.fixedBefore).toBe(0);
    expect(report.tokens).toEqual({ promptTokens: 200, completionTokens: 20, cachedPromptTokens: 5 });
    expect(report.costCny).toBeGreaterThan(0);
    expect(report.estimateCny).toBeGreaterThan(0);
    expect(report.capCny).toBe(0.059);
    expect(report.gate).toEqual({ allowed: true });
    expect(report.cases.map((item) => item.qid)).toEqual([...FAILURES]);
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('f1')).toMatchObject({
      reason: 'fixed', fixed: true, repairedOk: true, statement: 'PREV f1', repaired: 'FIX f1',
    });
    expect(byQid.get('f1')?.feedback).toContain('The engine refused the statement: bad previous query');
    expect(byQid.get('f2')).toMatchObject({ reason: 'provider-error', fixed: false, error: 'deepseek is down' });
    expect(byQid.get('f2')?.feedback).toContain('The engine refused the statement: plain previous failure');
    expect(byQid.get('f3')).toMatchObject({ reason: 'provider-error', fixed: false, error: 'plain provider failure' });
    expect(byQid.get('f4')).toMatchObject({ reason: 'no-query', fixed: false });
    expect(byQid.get('f4')?.repaired).toBeUndefined();
    expect(byQid.get('f5')).toMatchObject({ reason: 'wrong', fixed: false, repairedOk: false, repaired: 'FIX f5' });
    expect(byQid.get('f5')?.feedback).toContain('The statement ran and returned no rows');
    expect(byQid.get('f6')).toMatchObject({ reason: 'engine-error', fixed: false, error: 'neo4j blew up' });
    expect(byQid.get('f7')).toMatchObject({ reason: 'engine-error', fixed: false, error: 'plain engine failure' });
    expect(out[0]).toContain('flight_accident: full 1/7 fixed');
    expect(seen).toContain('FIX f1');
  });

  it('runs the slice with the registered quota and the default logger and clock', async () => {
    const files = fixture();
    const report = await round2Graph({
      graph: GRAPH,
      stage: 'slice',
      round1Path: files.round1,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      run: standardRun(),
      provider: standardProvider(),
    });
    expect(report.stage).toBe('slice');
    expect(report.selected).toBe(SLICE_QUOTA[GRAPH]);
    expect(report.capCny).toBe(0.025);
    expect(Number.isNaN(Date.parse(report.generatedAt))).toBe(false);
    expect(report.gate.allowed).toBe(true);
  });

  it('refuses a full stage without a cleared slice report and any unpriced or over-cap stage', async () => {
    const files = fixture();
    const base = {
      graph: GRAPH,
      round1Path: files.round1,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      run: standardRun(),
      log: () => undefined,
    } as const;
    await expect(round2Graph({ ...base, stage: 'full', provider: standardProvider() }))
      .rejects.toThrow('the full stage requires --slice-report');
    const notCleared = join(files.dir, 'not-cleared.json');
    writeFileSync(notCleared, JSON.stringify({ stage: 'slice', verdict: 'not-cleared', selected: 120, fixed: 3 }));
    await expect(round2Graph({ ...base, stage: 'full', provider: standardProvider(), sliceReportPath: notCleared }))
      .rejects.toThrow('did not clear the slice gate');
    await expect(round2Graph({
      ...base,
      stage: 'slice',
      provider: providerOf(async () => { throw new Error('unused'); }, 'unpriced-model'),
    })).rejects.toThrow('no price on file for model unpriced-model');
    await expect(round2Graph({
      ...base,
      stage: 'slice',
      provider: providerOf(async () => { throw new Error('unused'); }),
      capCny: 0.0001,
    })).rejects.toThrow('safety estimate');
  });

  it('marks the report over cap when the measured bill exceeds the graph allocation', async () => {
    const files = fixture();
    const logged: string[] = [];
    const provider = providerOf(async (request) => response(
      JSON.stringify({ query: `FIX ${qidOf(request.messages[0]!.content as string)}`, kind: 'TABLE' }),
      { promptTokens: 50_000_000, completionTokens: 0 },
    ));
    const report = await round2Graph({
      graph: GRAPH,
      stage: 'slice',
      round1Path: files.round1,
      corpusPath: files.corpus,
      schemaPath: files.schema,
      run: standardRun(),
      provider,
      capCny: 0.02,
      log: (line) => logged.push(line),
    });
    expect(report.gate.allowed).toBe(false);
    expect(report.gate.reason).toContain('measured cost');
    expect(report.gate.reason).toContain('exceeds cap');
    expect(logged[0]).toContain('cost');
  });
});

describe('requireClearedTurn2SliceReport — only the slice artifact opens the full stage', () => {
  it('accepts a cleared slice report and refuses every other shape', () => {
    const files = fixture();
    expect(requireClearedTurn2SliceReport(files.sliceReport).fixed).toBe(13);
    const dir = files.dir;
    const write = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, body);
      return path;
    };
    expect(() => requireClearedTurn2SliceReport(join(dir, 'missing.json'))).toThrow('slice report not found');
    expect(() => requireClearedTurn2SliceReport(write('bad.json', 'not json'))).toThrow('is not JSON');
    expect(() => requireClearedTurn2SliceReport(write('arr.json', '[]'))).toThrow('is not an object');
    expect(() => requireClearedTurn2SliceReport(write('stage.json', JSON.stringify({ stage: 'full', verdict: 'cleared', selected: 120, fixed: 13 }))))
      .toThrow('is for stage full, not slice');
    expect(() => requireClearedTurn2SliceReport(write('verdict.json', JSON.stringify({ stage: 'slice', verdict: 'not-cleared', selected: 120, fixed: 13 }))))
      .toThrow('did not clear the slice gate');
    expect(() => requireClearedTurn2SliceReport(write('selected.json', JSON.stringify({ stage: 'slice', verdict: 'cleared', selected: 119, fixed: 13 }))))
      .toThrow('selected 119 failures, expected 120');
    expect(() => requireClearedTurn2SliceReport(write('nofixed.json', JSON.stringify({ stage: 'slice', verdict: 'cleared', selected: 120 }))))
      .toThrow('below 13');
    expect(() => requireClearedTurn2SliceReport(write('low.json', JSON.stringify({ stage: 'slice', verdict: 'cleared', selected: 120, fixed: 5 }))))
      .toThrow('below 13');
  });
});

describe('mergeTurn2Reports — pooled stage decisions and McNemar', () => {
  it('clears a slice at 13 fixes of 120 within cap and reports the paired p', () => {
    const merged = mergeTurn2Reports([
      graphReport({
        graph: 'company', stage: 'slice', selected: 60, fixed: 6, costCny: 0.5,
        replay: { before: { passed: 0, total: 60 }, after: { passed: 0, total: 60 }, gained: 0, lost: 0 },
      }),
      graphReport({
        graph: 'nba', stage: 'slice', selected: 60, fixed: 7, costCny: 0.5,
        replay: { before: { passed: 0, total: 60 }, after: { passed: 0, total: 60 }, gained: 0, lost: 0 },
      }),
    ]);
    expect(merged.stage).toBe('slice');
    expect(merged.graphs).toEqual(['company', 'nba']);
    expect(merged.mechanism).toBe(MECHANISM_ID);
    expect(merged.total).toBe(120);
    expect(merged.baselinePassed).toBe(0);
    expect(merged.round1Fixed).toBe(ROUND1_FIXED);
    expect(merged.selected).toBe(120);
    expect(merged.fixed).toBe(13);
    expect(merged.accuracy).toBeCloseTo(10.8333, 4);
    expect(merged.minFixes).toBe(SLICE_MIN_FIXES);
    expect(merged.p).toBeCloseTo(2.44140625e-4, 10);
    expect(merged.verdict).toBe('cleared');
    expect(merged.reasons).toEqual([]);
    expect(merged.costCny).toBe(1);
    expect(merged.perGraph).toEqual({
      company: { selected: 60, fixed: 6, residual: 7 },
      nba: { selected: 60, fixed: 7, residual: 7 },
    });
  });

  it('refuses a slice below the fix gate, off the selected size, over cap or with a blocked graph', () => {
    const merged = mergeTurn2Reports([
      graphReport({
        stage: 'slice', selected: 100, fixed: 5, costCny: 1.5, gate: { allowed: false, reason: 'over' },
        replay: { before: { passed: 0, total: 100 }, after: { passed: 0, total: 100 }, gained: 0, lost: 0 },
      }),
    ]);
    expect(merged.verdict).toBe('not-cleared');
    expect(merged.reasons).toEqual([
      'total cost ¥1.50 exceeds the ¥1.00 stage cap',
      'at least one graph report did not allow its measured cost',
      'slice selected 100 failures, expected 120',
      'fixed 5 of 100 failures, below the 13-fix slice gate',
    ]);
    const unpriced = mergeTurn2Reports([
      graphReport({
        stage: 'slice', selected: 120, fixed: 13, costCny: null,
        replay: { before: { passed: 0, total: 120 }, after: { passed: 0, total: 120 }, gained: 0, lost: 0 },
      }),
    ]);
    expect(unpriced.costCny).toBeNull();
    expect(unpriced.verdict).toBe('not-cleared');
    expect(unpriced.reasons).toContain('cost is unpriced, so the stage cap cannot be checked');
  });

  it('handles an empty denominator without dividing by zero', () => {
    const merged = mergeTurn2Reports([
      graphReport({
        stage: 'slice', selected: 0, fixed: 0, costCny: 0,
        replay: { before: { passed: 0, total: 0 }, after: { passed: 0, total: 0 }, gained: 0, lost: 0 },
      }),
    ]);
    expect(merged.accuracy).toBe(0);
    expect(merged.verdict).toBe('not-cleared');
  });

  it('clears a full stage at 24 fixes over the 2,348 denominator and 2,109 baseline', () => {
    const merged = mergeTurn2Reports([
      graphReport({
        graph: 'company', selected: 120, fixed: 12, costCny: 0.75,
        replay: { before: { passed: 1000, total: 1100 }, after: { passed: 1000, total: 1100 }, gained: 0, lost: 0 },
      }),
      graphReport({
        graph: 'flight_accident', selected: 117, fixed: 12, costCny: 0.75,
        replay: { before: { passed: 1109, total: 1248 }, after: { passed: 1109, total: 1248 }, gained: 0, lost: 0 },
      }),
    ]);
    expect(merged.stage).toBe('full');
    expect(merged.total).toBe(TOTAL);
    expect(merged.baselinePassed).toBe(ROUND1_PASSED);
    expect(merged.selected).toBe(237);
    expect(merged.fixed).toBe(24);
    expect(merged.accuracy).toBeCloseTo(90.8433, 4);
    expect(merged.minFixes).toBe(FULL_MIN_FIXES);
    expect(merged.verdict).toBe('cleared');
    expect(merged.reasons).toEqual([]);
    expect(merged.costCny).toBe(1.5);
  });

  it('refuses a full stage below 24 fixes, with wrong denominators or over cap', () => {
    const merged = mergeTurn2Reports([
      graphReport({
        selected: 237, fixed: 10, costCny: 2.5, gate: { allowed: false },
        replay: { before: { passed: 1800, total: 2000 }, after: { passed: 1800, total: 2000 }, gained: 0, lost: 0 },
      }),
    ]);
    expect(merged.verdict).toBe('not-supported');
    expect(merged.reasons).toEqual([
      'total cost ¥2.50 exceeds the ¥2.00 stage cap',
      'at least one graph report did not allow its measured cost',
      'full denominator is 2000, expected 2348',
      'baseline passed 1800, expected 2109',
      'fixed 10 of 237 residual failures, below the 24-fix bar (2133/2348 = 90.84%)',
    ]);
    const unpriced = mergeTurn2Reports([
      graphReport({
        selected: 237, fixed: 24, costCny: null,
        replay: { before: { passed: 2109, total: 2348 }, after: { passed: 2109, total: 2348 }, gained: 0, lost: 0 },
      }),
    ]);
    expect(unpriced.costCny).toBeNull();
    expect(unpriced.verdict).toBe('not-supported');
    expect(unpriced.reasons).toEqual(['cost is unpriced, so the stage cap cannot be checked']);
  });

  it('refuses empty, duplicated and mixed-stage inputs', () => {
    expect(() => mergeTurn2Reports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeTurn2Reports([graphReport({ graph: 'nba' }), graphReport({ graph: 'nba' })])).toThrow('merge got two reports for one graph');
    expect(() => mergeTurn2Reports([graphReport({ graph: 'nba', stage: 'slice' }), graphReport({ graph: 'company', stage: 'full' })])).toThrow('merge cannot mix slice and full stages');
  });
});

describe('parseArgs — the command line contract', () => {
  it('parses a full graph stage with every option and skips --kg', () => {
    expect(parseArgs([
      '--stage', 'full', '--graph', GRAPH, '--round1', 'r.json', '--corpus', 'c.json', '--schema', 's.json',
      '--out', 'o.json', '--concurrency', '2', '--cap', '0.5', '--slice-report', 'slice.json', '--kg', 'kg.json',
    ])).toEqual({
      kind: 'graph',
      graph: GRAPH,
      stage: 'full',
      round1: 'r.json',
      corpus: 'c.json',
      schema: 's.json',
      out: 'o.json',
      concurrency: 2,
      capCny: 0.5,
      sliceReportPath: 'slice.json',
    });
    expect(parseArgs([
      '--stage', 'slice', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c', '--schema', 's',
    ])).toEqual({
      kind: 'graph',
      graph: GRAPH,
      stage: 'slice',
      round1: 'r',
      corpus: 'c',
      schema: 's',
      out: DEFAULT_OUT,
      concurrency: 4,
    });
  });

  it('parses a merge and drops empty path fragments', () => {
    expect(parseArgs(['--stage', 'slice', '--merge', 'a.json,,b.json,', '--out', 'm.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      stage: 'slice',
      out: 'm.json',
    });
  });

  it('refuses missing values, unknown stages and graphs, and malformed numbers', () => {
    const refuse = (argv: readonly string[], message: string): void => {
      expect(() => parseArgs(argv)).toThrow(message);
    };
    refuse([], '--stage is required');
    refuse(['--stage', 'bogus'], '--stage is required');
    refuse(['--stage'], '--stage needs a value');
    refuse(['--stage', '--graph'], '--stage needs a value');
    refuse(['--stage', 'slice', '--merge', ''], '--merge needs at least one path');
    refuse(['--stage', 'slice'], '--graph is required unless --merge is given');
    refuse(['--stage', 'slice', '--graph', 'bogus'], '--graph must be one of');
    refuse(['--stage', 'slice', '--graph', GRAPH], '--round1, --corpus and --schema are required');
    refuse(['--stage', 'slice', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c'], '--round1, --corpus and --schema are required');
    refuse(['--stage', 'slice', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c', '--schema', 's', '--concurrency', '0'], '--concurrency must be a positive integer');
    refuse(['--stage', 'slice', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c', '--schema', 's', '--concurrency', 'x'], '--concurrency must be a positive integer');
    refuse(['--stage', 'slice', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c', '--schema', 's', '--cap', '0'], '--cap must be a positive yuan amount');
    refuse(['--stage', 'slice', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c', '--schema', 's', '--cap', 'nan'], '--cap must be a positive yuan amount');
    refuse(['--stage', 'slice', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c', '--schema', 's', '--unknown'], 'unrecognized argument: --unknown');
    refuse(['--stage', 'full', '--graph', GRAPH, '--round1', 'r', '--corpus', 'c', '--schema', 's', '--out'], '--out needs a value');
  });
});

describe('runCli and main — dispatch, merge and exit codes', () => {
  it('runs a graph stage with injected store, provider, clock and logger', async () => {
    const files = fixture();
    const out = join(files.dir, 'nested', 'report.json');
    const logs: string[] = [];
    const code = await runCli([
      '--stage', 'full', '--graph', GRAPH,
      '--round1', files.round1, '--corpus', files.corpus, '--schema', files.schema,
      '--slice-report', files.sliceReport,
      '--out', out, '--concurrency', '2',
    ], {
      env: {},
      run: standardRun(),
      provider: standardProvider(),
      log: (line) => logs.push(line),
      now: () => '2026-12-31T00:00:00.000Z',
    });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as RepairGraphReport;
    expect(written.generatedAt).toBe('2026-12-31T00:00:00.000Z');
    expect(written.fixed).toBe(1);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('runs a slice without a slice report and exits 3 when over cap', async () => {
    const files = fixture();
    const out = join(files.dir, 'slice-out.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let code: number;
    try {
      code = await runCli([
        '--stage', 'slice', '--graph', GRAPH,
        '--round1', files.round1, '--corpus', files.corpus, '--schema', files.schema,
        '--out', out,
      ], {
        run: standardRun(),
        provider: standardProvider(),
      });
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as RepairGraphReport;
    expect(written.stage).toBe('slice');
    expect(written.selected).toBe(3);
    const huge = providerOf(async (request) => response(
      JSON.stringify({ query: `FIX ${qidOf(request.messages[0]!.content as string)}`, kind: 'TABLE' }),
      { promptTokens: 50_000_000, completionTokens: 0 },
    ));
    const overCode = await runCli([
      '--stage', 'slice', '--graph', GRAPH,
      '--round1', files.round1, '--corpus', files.corpus, '--schema', files.schema,
      '--cap', '0.02', '--out', join(files.dir, 'over.json'),
    ], { run: standardRun(), provider: huge, log: () => undefined });
    expect(overCode).toBe(3);
  });

  it('merges graph reports, writes the report and logs the projection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-turn2-merge-'));
    const first = join(dir, 'first.json');
    const second = join(dir, 'second.json');
    const out = join(dir, 'nested', 'merged.json');
    writeFileSync(first, JSON.stringify(graphReport({
      graph: 'company', stage: 'slice', selected: 60, fixed: 6, costCny: 0.5,
      replay: { before: { passed: 0, total: 60 }, after: { passed: 0, total: 60 }, gained: 0, lost: 0 },
    })));
    writeFileSync(second, JSON.stringify(graphReport({
      graph: 'nba', stage: 'slice', selected: 60, fixed: 7, costCny: 0.5,
      replay: { before: { passed: 0, total: 60 }, after: { passed: 0, total: 60 }, gained: 0, lost: 0 },
    })));
    const logs: string[] = [];
    const code = await main(['--stage', 'slice', '--merge', `${first},${second}`, '--out', out], {
      log: (line) => logs.push(line),
    });
    expect(code).toBe(0);
    expect(logs[0]).toContain('slice: fixed 13/120');
    expect(logs[0]).toContain('verdict cleared');
    expect(JSON.parse(readFileSync(out, 'utf8')).verdict).toBe('cleared');
  });

  it('uses the default logger for merge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-turn2-default-'));
    const single = join(dir, 'one.json');
    const out = join(dir, 'merged.json');
    writeFileSync(single, JSON.stringify(graphReport({
      stage: 'slice', selected: 120, fixed: 13, costCny: 1,
      replay: { before: { passed: 0, total: 120 }, after: { passed: 0, total: 120 }, gained: 0, lost: 0 },
    })));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await runCli(['--stage', 'slice', '--merge', single, '--out', out])).toBe(0);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('uses an opened store, closes it, and refuses when there is no store or key', async () => {
    const files = fixture();
    let closed = 0;
    const logs: string[] = [];
    const code = await runCli([
      '--stage', 'full', '--graph', GRAPH,
      '--round1', files.round1, '--corpus', files.corpus, '--schema', files.schema,
      '--slice-report', files.sliceReport, '--out', join(files.dir, 'opened.json'),
    ], {
      env: {},
      log: (line) => logs.push(line),
      openStore: async (_argv, _env, log) => {
        log('opened fake store');
        return { run: standardRun(), close: async () => { closed += 1; } };
      },
      provider: standardProvider(),
    });
    expect(code).toBe(0);
    expect(closed).toBe(1);
    expect(logs[0]).toBe('opened fake store');

    const noStoreLogs: string[] = [];
    await expect(runCli([
      '--stage', 'slice', '--graph', GRAPH,
      '--round1', files.round1, '--corpus', files.corpus, '--schema', files.schema,
    ], { env: {}, log: (line) => noStoreLogs.push(line) })).rejects.toThrow('no store');
    expect(noStoreLogs[0]).toContain('NEO4J_PASSWORD is required');

    let closedOnFailure = false;
    await expect(runCli([
      '--stage', 'slice', '--graph', GRAPH,
      '--round1', files.round1, '--corpus', files.corpus, '--schema', files.schema,
    ], {
      env: {},
      log: () => undefined,
      openStore: async () => ({ run: standardRun(), close: async () => { closedOnFailure = true; } }),
    })).rejects.toThrow('DEEPSEEK_API_KEY');
    expect(closedOnFailure).toBe(true);
  });

  it('checks a merged slice report in --check-slice mode before a full dispatch', async () => {
    const files = fixture();
    const logs: string[] = [];
    expect(await runCli(['--check-slice', files.sliceReport], { log: (line) => logs.push(line) })).toBe(0);
    expect(logs[0]).toContain('round-2 slice report cleared');
    const notCleared = join(files.dir, 'not-cleared-check.json');
    writeFileSync(notCleared, JSON.stringify({ stage: 'slice', verdict: 'not-cleared', selected: 120, fixed: 3 }));
    await expect(runCli(['--check-slice', notCleared], { log: () => undefined })).rejects.toThrow('did not clear');
    await expect(runCli(['--check-slice'], { log: () => undefined })).rejects.toThrow('takes exactly one report path');
    await expect(runCli(['--check-slice', '--extra'], { log: () => undefined })).rejects.toThrow('takes exactly one report path');
    await expect(runCli(['--check-slice', files.sliceReport, 'extra'], { log: () => undefined })).rejects.toThrow('takes exactly one report path');
  });

  it('exposes Refusal errors through main', async () => {
    await expect(main(['--stage', 'bogus'], { log: () => undefined })).rejects.toBeInstanceOf(RepairError);
  });
});
