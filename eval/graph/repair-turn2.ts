/**
 * A conditional second repair turn on the residual of the round-477 repair arm.
 *
 * Round 477 fixed 92 of the 331 post-clause CypherBench failures (2,109/2,348 = 89.82%), leaving
 * 239 residual failures, 237 of them actionable (2 have no recorded statement). This arm re-asks
 * only those 237 residual failures, one call each, and never re-asks the 2,017 questions the
 * shipped arm already answers or the 92 the first repair turn fixed — so it cannot lose a question
 * either arm already passed. The round-2 prompt is the round-1 prompt shape: the same schema DDL,
 * the question, the statement round 1 produced (`repaired`, or the recorded statement when round 1
 * produced none), and the actual execution result of that statement read from the database now.
 *
 * Round 1 is read from the merged shard reports of run 52867135611 (the seven
 * `graph-repair-shard-<graph>-full` artifacts); the question, gold query and released answer come
 * from the corpus. Counts are checked per graph against the frozen round-1 invariants before any
 * model call: 92 fixed, 237 actionable residual, 2,109 already passed.
 *
 * Stages and bars (registered in `eval/prearms/cypher-repair-turn2.json`):
 *
 * - `slice`: a deterministic 120-failure slice (fixed per-graph quotas over the 237 residual
 *   failures), cap CNY 1.00, clears at 13 fixes — the same rate (24/237) the full bar needs.
 * - `full`: all 237 residual failures, cap CNY 2.00, requires `--slice-report` carrying a cleared
 *   merged slice report, and clears at 24 fixes (2,133/2,348 = 90.84%, +1.02pp over the shipped
 *   89.82%). With zero losses the paired exact McNemar p for 24 wins against 0 losses is 1.2e-7,
 *   so the +1.0pp count bar implies p < 0.05.
 */
import { llmTargetFromEnv } from '../providers.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { schemaDdl } from '@agentix-e/nl2charts-ai/graph';
import { casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchGraph } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import type { Runner } from './fidelity.js';
import { graphSchemaOfBench, parseCypherBenchSchema } from './schema.js';
import {
  MAX_PREVIEW_ROWS,
  MAX_TOKENS,
  RepairError,
  buildRepairMessages,
  estimateRepairCny,
  extractRepairQuery,
  previewRows,
  selectionRank,
} from './repair-arm.js';
import type { RepairCase, RepairFailure, RepairGraphReport } from './repair-arm.js';
import { billOf, formatYuan } from '../price.js';
import { mapPool } from '../semantic-bird.js';
import { providerFromEnv } from './run.js';
import { openStore } from './store.js';
import { runIfEntry } from './entry.js';

export const STAGES = ['slice', 'full'] as const;
export type StageName = (typeof STAGES)[number];

export const MECHANISM_ID = 'cypher-failure-repair-turn-2';
export const ARM = 'llm-link-exemplar-mask-resolve-retry-arrow-clauses-repair-turn2';
export const FROZEN_RUN = 49479122908;
export const ROUND1_RUN = 52867135611;
export const TOTAL = 2348;
export const ROUND1_BASELINE_PASSED = 2017;
export const ROUND1_FIXED = 92;
export const ROUND1_PASSED = 2109;
export const RESIDUAL_ACTIONABLE_TOTAL = 237;

/** Round-1 invariants per graph: fixed by turn 1, passed after turn 1, and actionable residual. */
export const ROUND1_FIXED_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  company: 9,
  fictional_character: 38,
  flight_accident: 4,
  geography: 15,
  movie: 11,
  nba: 0,
  politics: 15,
};
export const ROUND1_PASSED_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  company: 310,
  fictional_character: 314,
  flight_accident: 182,
  geography: 329,
  movie: 366,
  nba: 260,
  politics: 348,
};
export const RESIDUAL_ACTIONABLE: Readonly<Record<CypherBenchGraph, number>> = {
  company: 37,
  fictional_character: 70,
  flight_accident: 7,
  geography: 37,
  movie: 35,
  nba: 9,
  politics: 42,
};

/** The deterministic 120-failure slice over the 237 actionable residual failures. */
export const SLICE_SIZE = 120;
export const SLICE_QUOTA: Readonly<Record<CypherBenchGraph, number>> = {
  company: 19,
  fictional_character: 35,
  flight_accident: 3,
  geography: 19,
  movie: 18,
  nba: 5,
  politics: 21,
};

/** The full bar: +1.0pp over 2,109/2,348 is 24 fixes (2,133/2,348 = 90.84%). */
export const FULL_MIN_FIXES = 24;
/** The slice gate: ceil(120 * 24 / 237) = 13 fixes, the same rate the full bar requires. */
export const SLICE_MIN_FIXES = 13;
export const STAGE_CAPS_CNY: Readonly<Record<StageName, number>> = { slice: 1, full: 2 };
export const SAFETY_MULTIPLE = 1.5;
export const DEFAULT_OUT = 'eval/out/repair-turn2-report.json';

export interface Round1Case {
  readonly qid: string;
  readonly fixed: boolean;
  readonly reason: string;
  readonly repaired?: string;
  readonly statement?: string;
}

export interface Round1Report {
  readonly graph: CypherBenchGraph;
  readonly fixed: number;
  readonly passedBefore: number;
  readonly total: number;
  readonly cases: readonly Round1Case[];
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RepairError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

/** Load one round-1 shard report (`repair-<graph>.json` from run 52867135611). */
export function loadRound1Report(path: string): Round1Report {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new RepairError(`${path}: not JSON: ${(error as Error).message}`);
  }
  const record = asRecord(raw, path);
  if (typeof record['graph'] !== 'string' || typeof record['stage'] !== 'string' || record['stage'] !== 'full') {
    throw new RepairError(`${path}: expected a full-stage graph report`);
  }
  const graph = record['graph'];
  if (!(Object.keys(ROUND1_FIXED_BY_GRAPH) as string[]).includes(graph)) {
    throw new RepairError(`${path}: unknown graph ${graph}`);
  }
  const replay = asRecord(record['replay'], `${path}: replay`);
  const after = asRecord(replay['after'], `${path}: replay.after`);
  if (typeof after['passed'] !== 'number' || typeof after['total'] !== 'number' || typeof record['fixed'] !== 'number') {
    throw new RepairError(`${path}: replay.after.passed, replay.after.total and fixed must be numbers`);
  }
  const casesRaw = record['cases'];
  if (!Array.isArray(casesRaw)) throw new RepairError(`${path}: cases must be a list`);
  const cases: Round1Case[] = casesRaw.map((entry, index) => {
    const item = asRecord(entry, `${path}: cases[${String(index)}]`);
    if (typeof item['qid'] !== 'string' || typeof item['fixed'] !== 'boolean' || typeof item['reason'] !== 'string') {
      throw new RepairError(`${path}: cases[${String(index)}] needs qid, fixed and reason`);
    }
    if (item['repaired'] !== undefined && typeof item['repaired'] !== 'string') {
      throw new RepairError(`${path}: cases[${String(index)}].repaired must be a string when present`);
    }
    if (item['statement'] !== undefined && typeof item['statement'] !== 'string') {
      throw new RepairError(`${path}: cases[${String(index)}].statement must be a string when present`);
    }
    return {
      qid: item['qid'],
      fixed: item['fixed'],
      reason: item['reason'],
      ...(typeof item['repaired'] === 'string' ? { repaired: item['repaired'] } : {}),
      ...(typeof item['statement'] === 'string' ? { statement: item['statement'] } : {}),
    };
  });
  return {
    graph: graph as CypherBenchGraph,
    fixed: record['fixed'],
    passedBefore: after['passed'],
    total: after['total'],
    cases,
  };
}

export interface ResidualPlan {
  readonly graph: CypherBenchGraph;
  readonly round1Passed: number;
  readonly total: number;
  readonly failures: readonly RepairFailure[];
}

/**
 * Build the actionable residual failures of one graph from the round-1 report and the corpus.
 * Refuses before any model call when the round-1 invariants disagree with the frozen values.
 */
export function residualPlan(options: {
  readonly graph: CypherBenchGraph;
  readonly corpusText: string;
  readonly round1: Round1Report;
}): ResidualPlan {
  const { graph, round1 } = options;
  if (round1.graph !== graph) throw new RepairError(`round-1 report is for ${round1.graph}, not ${graph}`);
  const fixedCount = round1.cases.filter((item) => item.fixed).length;
  if (fixedCount !== round1.fixed) {
    throw new RepairError(`${graph}: round-1 report says ${String(round1.fixed)} fixed but cases hold ${String(fixedCount)}`);
  }
  if (fixedCount !== ROUND1_FIXED_BY_GRAPH[graph]) {
    throw new RepairError(`${graph}: round-1 fixed ${String(fixedCount)}, the frozen count is ${String(ROUND1_FIXED_BY_GRAPH[graph])}`);
  }
  const round1Passed = round1.passedBefore + fixedCount;
  if (round1Passed !== ROUND1_PASSED_BY_GRAPH[graph]) {
    throw new RepairError(`${graph}: round-1 passed ${String(round1Passed)}, the frozen count is ${String(ROUND1_PASSED_BY_GRAPH[graph])}`);
  }
  const corpus = parseCypherBench(options.corpusText);
  const cases = new Map(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const failures: RepairFailure[] = [];
  for (const item of round1.cases) {
    if (item.fixed || item.reason === 'unrepairable') continue;
    const bench = cases.get(item.qid);
    if (bench === undefined) throw new RepairError(`${graph}: round-1 failure ${item.qid} is not in the corpus`);
    const previous = item.repaired ?? item.statement ?? '';
    if (previous.trim() === '') continue;
    failures.push({
      qid: bench.qid,
      graph,
      question: bench.question,
      answer: bench.answer,
      gold: bench.gold,
      statement: previous,
      outcome: 'failed',
    });
  }
  if (failures.length !== RESIDUAL_ACTIONABLE[graph]) {
    throw new RepairError(
      `${graph}: round-1 report yields ${String(failures.length)} actionable residual failures, expected ${String(RESIDUAL_ACTIONABLE[graph])}`,
    );
  }
  return { graph, round1Passed, total: round1.total, failures };
}

/** Select the deterministic slice or the whole residual list for one graph. */
export function selectTurn2Failures(
  graph: CypherBenchGraph,
  failures: readonly RepairFailure[],
  stage: StageName,
): readonly RepairFailure[] {
  const ordered = [...failures].sort((left, right) => {
    const byRank = selectionRank(graph, left.qid).localeCompare(selectionRank(graph, right.qid));
    return byRank === 0 ? left.qid.localeCompare(right.qid) : byRank;
  });
  if (stage === 'full') return ordered;
  const quota = SLICE_QUOTA[graph];
  if (quota === undefined) throw new RepairError(`no slice quota for graph ${graph}`);
  return ordered.slice(0, quota);
}

/** The share of a stage cap one graph may spend, proportional to its residual question count. */
export function stageCapFor(graph: CypherBenchGraph, stage: StageName): number {
  const whole = STAGE_CAPS_CNY[stage];
  const total = stage === 'slice' ? SLICE_SIZE : RESIDUAL_ACTIONABLE_TOTAL;
  const count = stage === 'slice' ? SLICE_QUOTA[graph] : RESIDUAL_ACTIONABLE[graph];
  return Math.floor(whole * (count / total) * 10000) / 10000;
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export interface Turn2GraphOptions {
  readonly graph: CypherBenchGraph;
  readonly stage: StageName;
  readonly round1Path: string;
  readonly corpusPath: string;
  readonly schemaPath: string;
  readonly run: Runner;
  readonly provider: LlmProvider;
  readonly concurrency?: number;
  readonly capCny?: number;
  readonly maxTokens?: number;
  readonly sliceReportPath?: string;
  readonly now?: () => string;
  readonly log?: (line: string) => void;
}

/** Run one graph's second repair turn. Refuses before any call when a gate or invariant fails. */
export async function round2Graph(options: Turn2GraphOptions): Promise<RepairGraphReport> {
  if (options.stage === 'full') {
    if (options.sliceReportPath === undefined) {
      throw new RepairError('the full stage requires --slice-report with the merged round-2 slice report that cleared the gate');
    }
    requireClearedTurn2SliceReport(options.sliceReportPath);
  }
  const corpusText = readFileSync(options.corpusPath, 'utf8');
  const schemaText = readFileSync(options.schemaPath, 'utf8');
  const round1 = loadRound1Report(options.round1Path);
  const plan = residualPlan({ graph: options.graph, corpusText, round1 });
  const selected = selectTurn2Failures(options.graph, plan.failures, options.stage);
  const schema = graphSchemaOfBench(parseCypherBenchSchema(schemaText));
  const schemaBlock = schemaDdl(schema, 'cypher', 'ddl', false);
  const model = options.provider.model;
  const maxTokens = options.maxTokens ?? MAX_TOKENS;
  const promptChars = schemaBlock.length + 1_200;
  const estimateCny = estimateRepairCny(model, promptChars, selected.length);
  if (estimateCny === undefined) {
    throw new RepairError(`no price on file for model ${model}; refusing to dispatch an unpriced stage`);
  }
  const capCny = options.capCny ?? stageCapFor(options.graph, options.stage);
  const safety = roundFour(estimateCny * SAFETY_MULTIPLE);
  if (safety > capCny) {
    throw new RepairError(
      `${options.stage}: safety estimate ${formatYuan(safety)} exceeds cap ${formatYuan(capCny)} before any call`,
    );
  }
  const tokens: { promptTokens: number; completionTokens: number; cachedPromptTokens: number } = {
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
  };
  const cases: RepairCase[] = await mapPool(selected, options.concurrency ?? 4, async (failure) => {
    let feedback: string;
    try {
      feedback = previewRows(await options.run(failure.statement));
    } catch (error) {
      feedback = `The engine refused the statement: ${error instanceof Error ? error.message : String(error)}`;
    }
    const messages = buildRepairMessages(schemaBlock, failure, feedback);
    let reply: string;
    try {
      const response = await options.provider.complete({ messages, temperature: 0, maxTokens });
      if (response.usage !== undefined) {
        tokens.promptTokens += response.usage.promptTokens;
        tokens.completionTokens += response.usage.completionTokens;
        tokens.cachedPromptTokens += response.usage.cachedPromptTokens ?? 0;
      }
      reply = response.text;
    } catch (error) {
      return {
        qid: failure.qid, selected: true, outcome: 'failed', statement: failure.statement, feedback,
        repairedOk: false, fixed: false, reason: 'provider-error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const repaired = extractRepairQuery(reply);
    if (repaired === undefined) {
      return { qid: failure.qid, selected: true, outcome: 'failed', statement: failure.statement, feedback, repairedOk: false, fixed: false, reason: 'no-query' as const };
    }
    const orderMatters = /\border\s+by\b/i.test(failure.gold);
    try {
      const rows = await options.run(repaired);
      const predicted = rows.rows.map((row) => rows.columns.map((column) => row[column]));
      const ok = rowsAgree(predicted, failure.answer, { orderMatters }).agree;
      return {
        qid: failure.qid, selected: true, outcome: 'failed', statement: failure.statement, feedback, repaired,
        repairedOk: ok, fixed: ok, reason: ok ? ('fixed' as const) : ('wrong' as const),
      };
    } catch (error) {
      return {
        qid: failure.qid, selected: true, outcome: 'failed', statement: failure.statement, feedback, repaired,
        repairedOk: false, fixed: false, reason: 'engine-error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  const sorted = cases.slice().sort((left, right) => left.qid.localeCompare(right.qid));
  const fixed = sorted.filter((item) => item.fixed).length;
  const measured = roundFour(billOf(model, tokens) as number);
  const allowed = measured <= capCny + 1e-9;
  const log = options.log ?? (() => undefined);
  log(`${options.graph}: ${options.stage} ${String(fixed)}/${String(selected.length)} fixed, cost ${formatYuan(measured)}`);
  return {
    graph: options.graph,
    stage: options.stage,
    mechanism: MECHANISM_ID,
    arm: ARM,
    model,
    provider: options.provider.id,
    generatedAt: (options.now ?? (() => new Date().toISOString()))(),
    protocol: {
      temperature: 0,
      maxTokens,
      maxPreviewRows: MAX_PREVIEW_ROWS,
      fullBarFixes: FULL_MIN_FIXES,
      sliceMinFixes: SLICE_MIN_FIXES,
    },
    replay: {
      before: { passed: plan.round1Passed, total: plan.total },
      after: { passed: plan.round1Passed, total: plan.total },
      gained: 0,
      lost: 0,
    },
    expectedFailures: RESIDUAL_ACTIONABLE[options.graph],
    actualFailures: plan.failures.length,
    repairableFailures: plan.failures.length,
    selected: selected.length,
    fixed,
    fixedBefore: 0,
    tokens,
    costCny: measured,
    estimateCny: roundFour(estimateCny),
    capCny,
    gate: {
      allowed,
      ...(allowed ? {} : { reason: `measured cost ${formatYuan(measured)} exceeds cap ${formatYuan(capCny)}` }),
    },
    cases: sorted,
  };
}

export interface MergedTurn2Report {
  readonly stage: StageName;
  readonly graphs: readonly string[];
  readonly mechanism: string;
  readonly total: number;
  readonly baselinePassed: number;
  readonly round1Fixed: number;
  readonly selected: number;
  readonly fixed: number;
  readonly accuracy: number;
  readonly minFixes: number;
  readonly p: number;
  readonly verdict: 'cleared' | 'not-cleared' | 'not-supported';
  readonly reasons: readonly string[];
  readonly costCny: number | null;
  readonly perGraph: Readonly<Record<string, { readonly selected: number; readonly fixed: number; readonly residual: number }>>;
}

/** Pool the seven graph reports and apply the registered decision rule. */
export function mergeTurn2Reports(reports: readonly RepairGraphReport[]): MergedTurn2Report {
  if (reports.length === 0) throw new RepairError('merge needs at least one graph report');
  const graphs = reports.map((report) => report.graph).sort();
  if (new Set(graphs).size !== graphs.length) throw new RepairError('merge got two reports for one graph');
  const stage = reports[0]?.stage as StageName;
  if (reports.some((report) => report.stage !== stage)) throw new RepairError('merge cannot mix slice and full stages');
  const selected = reports.reduce((sum, report) => sum + report.selected, 0);
  const fixed = reports.reduce((sum, report) => sum + report.fixed, 0);
  const baselinePassed = reports.reduce((sum, report) => sum + report.replay.after.passed, 0);
  const total = reports.reduce((sum, report) => sum + report.replay.after.total, 0);
  const costValues = reports.map((report) => report.costCny);
  const costCny = costValues.some((value) => value === null)
    ? null
    : roundFour(costValues.reduce<number>((sum, value) => sum + (value as number), 0));
  const reasons: string[] = [];
  if (costCny === null) reasons.push('cost is unpriced, so the stage cap cannot be checked');
  else if (costCny > STAGE_CAPS_CNY[stage]) reasons.push(`total cost ${formatYuan(costCny)} exceeds the ${formatYuan(STAGE_CAPS_CNY[stage])} stage cap`);
  if (reports.some((report) => !report.gate.allowed)) reasons.push('at least one graph report did not allow its measured cost');
  const p = mcnemarExact(fixed, 0);
  let verdict: MergedTurn2Report['verdict'];
  if (stage === 'slice') {
    if (selected !== SLICE_SIZE) reasons.push(`slice selected ${String(selected)} failures, expected ${String(SLICE_SIZE)}`);
    if (fixed < SLICE_MIN_FIXES) reasons.push(`fixed ${String(fixed)} of ${String(selected)} failures, below the ${String(SLICE_MIN_FIXES)}-fix slice gate`);
    verdict = reasons.length === 0 ? 'cleared' : 'not-cleared';
  } else {
    if (total !== TOTAL) reasons.push(`full denominator is ${String(total)}, expected ${String(TOTAL)}`);
    if (baselinePassed !== ROUND1_PASSED) reasons.push(`baseline passed ${String(baselinePassed)}, expected ${String(ROUND1_PASSED)}`);
    if (fixed < FULL_MIN_FIXES) {
      reasons.push(
        `fixed ${String(fixed)} of ${String(selected)} residual failures, below the ${String(FULL_MIN_FIXES)}-fix bar (${String(ROUND1_PASSED + FULL_MIN_FIXES)}/${String(TOTAL)} = 90.84%)`,
      );
    }
    verdict = reasons.length === 0 ? 'cleared' : 'not-supported';
  }
  return {
    stage,
    graphs,
    mechanism: MECHANISM_ID,
    total,
    baselinePassed,
    round1Fixed: ROUND1_FIXED,
    selected,
    fixed,
    accuracy: total === 0 ? 0 : roundFour(((baselinePassed + fixed) / total) * 100),
    minFixes: stage === 'slice' ? SLICE_MIN_FIXES : FULL_MIN_FIXES,
    p,
    verdict,
    reasons,
    costCny,
    perGraph: Object.fromEntries(reports.map((report) => [
      report.graph,
      { selected: report.selected, fixed: report.fixed, residual: report.actualFailures },
    ])),
  };
}

/** Read the merged slice report a full stage is dispatched against and refuse unless it cleared. */
export function requireClearedTurn2SliceReport(path: string): MergedTurn2Report {
  if (!existsSync(path)) throw new RepairError(`slice report not found at ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new RepairError(`slice report ${path} is not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RepairError(`slice report ${path} is not an object`);
  }
  const report = parsed as Partial<MergedTurn2Report>;
  if (report.stage !== 'slice') throw new RepairError(`slice report ${path} is for stage ${String(report.stage)}, not slice`);
  if (report.verdict !== 'cleared') throw new RepairError(`slice report ${path} did not clear the slice gate (verdict ${String(report.verdict)})`);
  if (report.selected !== SLICE_SIZE) throw new RepairError(`slice report ${path} selected ${String(report.selected)} failures, expected ${String(SLICE_SIZE)}`);
  if (typeof report.fixed !== 'number' || report.fixed < SLICE_MIN_FIXES) {
    throw new RepairError(`slice report ${path} fixed ${String(report.fixed)} failures, below ${String(SLICE_MIN_FIXES)}`);
  }
  return report as MergedTurn2Report;
}

export type Turn2Args =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly stage: StageName;
    readonly round1: string;
    readonly corpus: string;
    readonly schema: string;
    readonly out: string;
    readonly concurrency: number;
    readonly capCny?: number;
    readonly sliceReportPath?: string;
  }
  | { readonly kind: 'merge'; readonly inputs: readonly string[]; readonly stage: StageName; readonly out: string };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new RepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): Turn2Args {
  let stage: string | undefined;
  let graph: string | undefined;
  let round1: string | undefined;
  let corpus: string | undefined;
  let schema: string | undefined;
  let out = DEFAULT_OUT;
  let concurrency = 4;
  let capCny: number | undefined;
  let sliceReportPath: string | undefined;
  let merge: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--stage':
        stage = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--graph':
        graph = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--round1':
        round1 = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--corpus':
        corpus = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--schema':
        schema = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--out':
        out = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--merge': {
        const value = nextValue(argv, index, flag);
        merge = value;
        index += 1;
        break;
      }
      case '--slice-report':
        sliceReportPath = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--concurrency': {
        const raw = nextValue(argv, index, flag);
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) throw new RepairError(`--concurrency must be a positive integer, got ${raw}`);
        concurrency = value;
        index += 1;
        break;
      }
      case '--cap': {
        const raw = nextValue(argv, index, flag);
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0) throw new RepairError(`--cap must be a positive yuan amount, got ${raw}`);
        capCny = value;
        index += 1;
        break;
      }
      case '--kg':
        // Read by `openStore`, not by this parser.
        index += 1;
        break;
      default:
        throw new RepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (stage === undefined || !(STAGES as readonly string[]).includes(stage)) {
    throw new RepairError(`--stage is required: one of ${STAGES.join(', ')}`);
  }
  const stageName = stage as StageName;
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new RepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, stage: stageName, out };
  }
  if (graph === undefined) throw new RepairError('--graph is required unless --merge is given');
  if (!(Object.keys(RESIDUAL_ACTIONABLE) as string[]).includes(graph)) {
    throw new RepairError(`--graph must be one of ${Object.keys(RESIDUAL_ACTIONABLE).join(', ')}, got ${graph}`);
  }
  if (round1 === undefined || corpus === undefined || schema === undefined) {
    throw new RepairError('--round1, --corpus and --schema are required');
  }
  return {
    kind: 'graph',
    graph: graph as CypherBenchGraph,
    stage: stageName,
    round1,
    corpus,
    schema,
    out,
    concurrency,
    ...(capCny === undefined ? {} : { capCny }),
    ...(sliceReportPath === undefined ? {} : { sliceReportPath }),
  };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface Turn2Deps {
  readonly env?: NodeJS.ProcessEnv;
  readonly provider?: Turn2GraphOptions['provider'];
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: Turn2Deps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  if (argv[0] === '--check-slice') {
    const path = argv[1];
    if (path === undefined || path.startsWith('--') || argv.length > 2) {
      throw new RepairError('--check-slice takes exactly one report path');
    }
    const report = requireClearedTurn2SliceReport(path);
    log(`round-2 slice report cleared: fixed ${String(report.fixed)}/${String(report.selected)} residual failures`);
    return 0;
  }
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as RepairGraphReport);
    const merged = mergeTurn2Reports(reports);
    writeReport(args.out, merged);
    log(`${merged.stage}: fixed ${String(merged.fixed)}/${String(merged.selected)} residual failures (${merged.accuracy.toFixed(2)}% full projection, p=${merged.p.toExponential(2)}), verdict ${merged.verdict}`);
    return 0;
  }
  const env = deps.env ?? process.env;
  let close: (() => Promise<void>) | undefined;
  let run = deps.run;
  if (run === undefined) {
    const store = await (deps.openStore ?? openStore)(argv, env, log);
    if (store === undefined) throw new RepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const provider = deps.provider ?? providerFromEnv(env, llmTargetFromEnv(env).model);
    const report = await round2Graph({
      graph: args.graph,
      stage: args.stage,
      round1Path: args.round1,
      corpusPath: args.corpus,
      schemaPath: args.schema,
      run,
      provider,
      concurrency: args.concurrency,
      ...(args.capCny === undefined ? {} : { capCny: args.capCny }),
      ...(args.sliceReportPath === undefined ? {} : { sliceReportPath: args.sliceReportPath }),
      ...(deps.log === undefined ? {} : { log: deps.log }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    writeReport(args.out, report);
    return report.gate.allowed ? 0 : 3;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: Turn2Deps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
