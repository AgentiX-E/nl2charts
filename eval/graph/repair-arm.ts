/**
 * A conditional, database-grounded repair turn over the frozen CypherBench failures.
 *
 * The shipped Text2Cypher arm answers 2,017 of 2,348 questions (85.90%; the round-390 clause
 * replay over the frozen three-pass reading of run 49479122908). CypherGuard reports 88.50% with
 * a different model and a multi-turn database-grounded correction loop; the gap is 61 net wins.
 * This instrument tests the smallest candidate that could close it before any money is spent on a
 * larger loop: one repair call per **post-clause failure**, with the failed statement, the actual
 * Neo4j result (or the engine error), and the same schema the generator saw. Nothing else changes:
 * passing questions are never re-asked, so the arm cannot turn a correct answer into a wrong one.
 *
 * Why this is not the closed `error-rewrite` lever: that lever priced only the 12 engine-error
 * failures (a 0.51pp ceiling). This arm targets all 331 post-clause failures and reports its
 * result on a deterministic 120-failure slice before the full 331. The registered bar is the gap
 * itself: 61 fixed questions on the full denominator (2,078/2,348 = 88.50%). The slice gate is a
 * fixed 19.2% fix rate (23 of 120), and the full stage runs only if the slice clears it.
 */
import { llmTargetFromEnv } from '../providers.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LlmMessage, LlmProvider } from '@agentix-e/nl2charts-ai';
import { planFromReply, schemaDdl } from '@agentix-e/nl2charts-ai/graph';
import { casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { applyClauseRewrites } from './clause-rewrite.js';
import { vocabularyOf } from './clause-ceiling.js';
import { replayClauseNormaliser } from './clause-replay.js';
import type { ReplayReading } from './clause-replay.js';
import { rowsAgree } from './ex.js';
import type { EngineRows, Runner } from './fidelity.js';
import { graphSchemaOfBench, parseCypherBenchSchema } from './schema.js';
import { openStore } from './store.js';
import { providerFromEnv } from './run.js';
import { billOf, formatYuan } from '../price.js';
import { mapPool } from '../semantic-bird.js';
import { runIfEntry } from './entry.js';

export const STAGES = ['slice', 'full'] as const;
export type StageName = (typeof STAGES)[number];

export const ARM = 'llm-link-exemplar-mask-resolve-retry-arrow-clauses-repair';
export const MECHANISM_ID = 'cypher-failure-repair-turn';
export const FROZEN_RUN = 49479122908;
export const DEFAULT_OUT = 'eval/out/repair-report.json';
export const FULL_TOTAL = 2348;
export const FULL_BASELINE = 2017;
export const SOTA_CORRECT = 2078;
export const FULL_BAR_FIXES = SOTA_CORRECT - FULL_BASELINE;
export const SLICE_SIZE = 120;
export const DEFAULT_SLICE_CAP_CNY = 3;
export const DEFAULT_FULL_CAP_CNY = 8;
export const SAFETY_MULTIPLE = 1.5;

/** Post-clause failures per graph in the frozen round-390 replay (sum 331). */
export const EXPECTED_FAILURES: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 46,
  politics: 57,
  fictional_character: 109,
  geography: 52,
  company: 46,
  nba: 10,
  flight_accident: 11,
};

/** The deterministic 120-failure slice: proportional quotas, sum 120. */
export const SLICE_QUOTA: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 17,
  politics: 21,
  fictional_character: 40,
  geography: 19,
  company: 17,
  nba: 4,
  flight_accident: 2,
};

/** The slice gate: 19.2% of the selected failures, the same rate the full bar requires. */
export const SLICE_MIN_FIXES = 23;

/**
 * The share of a stage cap one graph may spend, proportional to the number of questions it asks.
 *
 * Each graph runs as its own dispatch because seven Neo4j stores do not fit one hosted runner.
 * Giving every graph the whole stage cap would let seven jobs spend seven caps between them, so
 * the cap is allocated before the run and the allocated shares sum to no more than the stage cap.
 * The value is floored to four decimals so the rounding cannot push the sum above the cap.
 */
export function stageCapFor(graph: CypherBenchGraph, stage: StageName): number {
  const whole = REGISTRATION.stageCapsCny[stage];
  const total = stage === 'slice'
    ? SLICE_SIZE
    : Object.values(EXPECTED_FAILURES).reduce((sum, value) => sum + value, 0);
  const count = stage === 'slice' ? (SLICE_QUOTA[graph] ?? 0) : (EXPECTED_FAILURES[graph] ?? 0);
  return Math.floor(whole * (count / total) * 10000) / 10000;
}

export const MAX_PREVIEW_ROWS = 3;
export const MAX_CELL_CHARS = 80;
export const MAX_TOKENS = 1024;

export interface RepairRegistration {
  readonly mechanism: string;
  readonly arm: string;
  readonly frozenRun: number;
  readonly total: number;
  readonly baselinePassed: number;
  readonly sotaCorrect: number;
  readonly fullBarFixes: number;
  readonly sliceSize: number;
  readonly sliceMinFixes: number;
  readonly expectedFailures: Readonly<Record<CypherBenchGraph, number>>;
  readonly sliceQuota: Readonly<Record<CypherBenchGraph, number>>;
  readonly stageCapsCny: Readonly<Record<StageName, number>>;
  readonly safetyMultiple: number;
}

export const REGISTRATION: RepairRegistration = {
  mechanism: MECHANISM_ID,
  arm: ARM,
  frozenRun: FROZEN_RUN,
  total: FULL_TOTAL,
  baselinePassed: FULL_BASELINE,
  sotaCorrect: SOTA_CORRECT,
  fullBarFixes: FULL_BAR_FIXES,
  sliceSize: SLICE_SIZE,
  sliceMinFixes: SLICE_MIN_FIXES,
  expectedFailures: EXPECTED_FAILURES,
  sliceQuota: SLICE_QUOTA,
  stageCapsCny: { slice: DEFAULT_SLICE_CAP_CNY, full: DEFAULT_FULL_CAP_CNY },
  safetyMultiple: SAFETY_MULTIPLE,
};

export interface FrozenDetail {
  readonly qid: string;
  readonly passes?: number;
  readonly outcome: string;
  readonly query?: string;
  readonly statement?: string;
  readonly errorCode?: string;
  readonly error?: string;
  readonly answerRows?: number;
  readonly predictedRows?: number;
}

export interface FrozenShard {
  readonly graph: string;
  readonly arm: string;
  readonly model?: string;
  readonly details: readonly FrozenDetail[];
}

export class RepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepairError';
  }
}

export function loadShard(path: string): FrozenShard {
  if (!existsSync(path)) throw new RepairError(`missing frozen baseline shard at ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new RepairError(`${path}: not JSON: ${(error as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new RepairError(`${path}: expected an object`);
  const record = raw as Record<string, unknown>;
  const details = record['details'];
  if (!Array.isArray(details)) throw new RepairError(`${path}: details must be a list`);
  if (typeof record['graph'] !== 'string' || typeof record['arm'] !== 'string') {
    throw new RepairError(`${path}: graph and arm must be strings`);
  }
  return {
    graph: record['graph'],
    arm: record['arm'],
    ...(typeof record['model'] === 'string' ? { model: record['model'] } : {}),
    details: details.map((entry, index) => {
      if (typeof entry !== 'object' || entry === null) throw new RepairError(`${path}: details[${String(index)}] is not an object`);
      const item = entry as Record<string, unknown>;
      if (typeof item['qid'] !== 'string' || typeof item['outcome'] !== 'string') {
        throw new RepairError(`${path}: details[${String(index)}] needs qid and outcome strings`);
      }
      return {
        qid: item['qid'],
        outcome: item['outcome'],
        ...(typeof item['passes'] === 'number' ? { passes: item['passes'] } : {}),
        ...(typeof item['query'] === 'string' ? { query: item['query'] } : {}),
        ...(typeof item['statement'] === 'string' ? { statement: item['statement'] } : {}),
        ...(typeof item['errorCode'] === 'string' ? { errorCode: item['errorCode'] } : {}),
        ...(typeof item['error'] === 'string' ? { error: item['error'] } : {}),
        ...(typeof item['answerRows'] === 'number' ? { answerRows: item['answerRows'] } : {}),
        ...(typeof item['predictedRows'] === 'number' ? { predictedRows: item['predictedRows'] } : {}),
      };
    }),
  };
}

/** Stable rank within a graph: hash order makes the slice independent of file order. */
export function selectionRank(graph: string, qid: string): string {
  return createHash('sha256').update(`${graph}\u0000${qid}`).digest('hex');
}

export interface RepairFailure {
  readonly qid: string;
  readonly graph: string;
  readonly question: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly gold: string;
  readonly statement: string;
  readonly outcome: string;
  readonly errorCode?: string;
  readonly error?: string;
  readonly fixedBefore?: boolean;
}

/** Select the deterministic slice or the full failure list for one graph. */
export function selectFailures(graph: CypherBenchGraph, failures: readonly RepairFailure[], stage: StageName): readonly RepairFailure[] {
  const ordered = [...failures].sort((left, right) => {
    const byRank = selectionRank(graph, left.qid).localeCompare(selectionRank(graph, right.qid));
    return byRank === 0 ? left.qid.localeCompare(right.qid) : byRank;
  });
  if (stage === 'full') return ordered;
  const quota = SLICE_QUOTA[graph];
  if (quota === undefined) throw new RepairError(`no slice quota for graph ${graph}`);
  return ordered.slice(0, quota);
}

/** Every post-clause failure with the statement the shipped arm actually sent (after rewriting). */
export function postClauseFailures(options: {
  readonly graph: string;
  readonly corpus: CypherBenchCorpus;
  readonly schemaText: string;
  readonly shard: FrozenShard;
  readonly replay: ReplayReading;
}): readonly RepairFailure[] {
  const cases = new Map(casesForGraph(options.corpus, options.graph).map((item) => [item.qid, item]));
  const details = new Map(options.shard.details.map((item) => [item.qid, item]));
  const vocabulary = vocabularyOf(parseCypherBenchSchema(options.schemaText));
  const failures: RepairFailure[] = [];
  for (const outcome of options.replay.cases) {
    if (outcome.after) continue;
    const bench = cases.get(outcome.qid);
    const detail = details.get(outcome.qid);
    if (bench === undefined || detail === undefined) continue;
    const recorded = detail.statement ?? '';
    const rewritten = recorded !== '' && outcome.changed
      ? applyClauseRewrites(recorded, bench.question, vocabulary).query
      : recorded;
    failures.push({
      qid: bench.qid,
      graph: options.graph,
      question: bench.question,
      answer: bench.answer,
      gold: bench.gold,
      statement: rewritten,
      outcome: detail.outcome,
      ...(detail.errorCode === undefined ? {} : { errorCode: detail.errorCode }),
      ...(detail.error === undefined ? {} : { error: detail.error }),
      ...(outcome.before ? { fixedBefore: true } : {}),
    });
  }
  return failures.sort((left, right) => left.qid.localeCompare(right.qid));
}

function clipCell(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

/** What the database actually did with the failed statement, bounded so the prompt stays small. */
export function previewRows(rows: EngineRows): string {
  const columns = rows.columns.join(', ');
  if (rows.rows.length === 0) return `The statement ran and returned no rows. Columns: ${columns || '(none)'}.`;
  const shown = rows.rows.slice(0, MAX_PREVIEW_ROWS).map((row) => `(${rows.columns.map((column) => clipCell(row[column])).join(', ')})`);
  const more = rows.rows.length > MAX_PREVIEW_ROWS ? ` … (+${String(rows.rows.length - MAX_PREVIEW_ROWS)} more rows)` : '';
  return `The statement ran and returned ${String(rows.rows.length)} row(s), columns: ${columns}. First rows: ${shown.join(' ')}${more}`;
}

/** The prompt for one repair turn. The schema is the DDL the generator reads; the rest is the failure. */
export function buildRepairMessages(schemaText: string, failure: RepairFailure, feedback: string): readonly LlmMessage[] {
  const content = [
    'You repair a Cypher query for a Neo4j graph. The previous query was generated for the question below and did not answer it correctly.',
    'Use the schema and the actual execution result to find the semantic or structural error, then write a corrected query.',
    `Schema:\n${schemaText}`,
    `Question: ${failure.question}`,
    `Previous query:\n${failure.statement}`,
    `Execution: ${feedback}`,
    'Reply with JSON only: {"query": "<one read-only Cypher query>", "kind": "<TABLE|SCALAR|SERIES|BOOLEAN|GRAPH|EMPTY>"}. Return no prose.',
  ].join('\n\n');
  return [{ role: 'user', content }];
}

/** Parse the repair reply; anything that is not one read-only Cypher statement is a miss. */
export function extractRepairQuery(reply: string): string | undefined {
  try {
    return planFromReply(reply, 'cypher').query;
  } catch {
    return undefined;
  }
}

export interface TokenCounts {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
}

export interface RepairCase {
  readonly qid: string;
  readonly selected: boolean;
  readonly outcome: string;
  readonly statement: string;
  readonly feedback: string;
  readonly repaired?: string;
  readonly repairedOk: boolean;
  readonly fixed: boolean;
  readonly reason: 'fixed' | 'wrong' | 'engine-error' | 'no-query' | 'provider-error' | 'unrepairable';
  readonly error?: string;
}

export interface RepairGraphReport {
  readonly graph: string;
  readonly stage: StageName;
  readonly mechanism: string;
  readonly arm: string;
  readonly model: string;
  readonly provider: string;
  readonly generatedAt: string;
  readonly protocol: {
    readonly temperature: number;
    readonly maxTokens: number;
    readonly maxPreviewRows: number;
    readonly fullBarFixes: number;
    readonly sliceMinFixes: number;
  };
  readonly replay: {
    readonly before: { readonly passed: number; readonly total: number };
    readonly after: { readonly passed: number; readonly total: number };
    readonly gained: number;
    readonly lost: number;
  };
  readonly expectedFailures: number;
  readonly actualFailures: number;
  readonly repairableFailures: number;
  readonly selected: number;
  readonly fixed: number;
  readonly fixedBefore: number;
  readonly tokens: TokenCounts;
  readonly costCny: number | null;
  readonly estimateCny: number | null;
  readonly capCny: number;
  readonly gate: { readonly allowed: boolean; readonly reason?: string };
  readonly cases: readonly RepairCase[];
}

export interface RepairGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly stage: StageName;
  readonly baselinePath: string;
  readonly corpusPath: string;
  readonly schemaPath: string;
  readonly run: Runner;
  readonly provider: LlmProvider;
  readonly concurrency?: number;
  readonly capCny?: number;
  readonly maxTokens?: number;
  readonly expectedFailures?: Readonly<Record<CypherBenchGraph, number>>;
  readonly sliceReportPath?: string;
  readonly now?: () => string;
  readonly log?: (line: string) => void;
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Upper-bound cost of a repair stage before any call: prompts at 4 chars/token plus a fixed reply. */
export function estimateRepairCny(model: string, promptChars: number, questions: number): number | undefined {
  if (questions === 0) return 0;
  const promptTokens = Math.ceil(promptChars / 4);
  return billOf(model, {
    promptTokens: promptTokens * questions,
    cachedPromptTokens: 0,
    completionTokens: 300 * questions,
  });
}

export interface ReplayDepsInput {
  readonly graph: CypherBenchGraph;
  readonly baselinePath: string;
  readonly corpusPath: string;
  readonly schemaPath: string;
  readonly run: Runner;
}

async function replayFor(options: ReplayDepsInput): Promise<ReplayReading> {
  return replayClauseNormaliser({
    graph: options.graph,
    corpus: options.corpusPath,
    schema: options.schemaPath,
    reading: options.baselinePath,
    run: options.run,
  });
}

/** Run one graph's repair stage. Throws before any model call when the stage cap or failure count is wrong. */
export async function repairGraph(options: RepairGraphOptions): Promise<RepairGraphReport> {
  const expected = (options.expectedFailures ?? EXPECTED_FAILURES)[options.graph];
  if (expected === undefined) throw new RepairError(`no frozen failure count for graph ${options.graph}`);
  if (options.stage === 'full') {
    if (options.sliceReportPath === undefined) {
      throw new RepairError('the full stage requires --slice-report with the merged slice report that cleared the gate');
    }
    requireClearedSliceReport(options.sliceReportPath);
  }
  const corpusText = readFileSync(options.corpusPath, 'utf8');
  const schemaText = readFileSync(options.schemaPath, 'utf8');
  const shard = loadShard(options.baselinePath);
  if (shard.graph !== options.graph) throw new RepairError(`shard is for ${shard.graph}, not ${options.graph}`);
  const replay = await replayFor(options);
  const post = postClauseFailures({
    graph: options.graph,
    corpus: parseCypherBench(corpusText),
    schemaText,
    shard,
    replay,
  });
  const actualFailing = replay.cases.filter((item) => !item.after).length;
  if (actualFailing !== expected) {
    throw new RepairError(
      `${options.graph}: clause replay finds ${String(actualFailing)} post-clause failures, the frozen count is ${String(expected)}`,
    );
  }
  const selected = selectFailures(options.graph, post, options.stage);
  const repairable = selected.filter((item) => item.statement.trim() !== '');
  const schema = graphSchemaOfBench(parseCypherBenchSchema(schemaText));
  const schemaBlock = schemaDdl(schema, 'cypher', 'ddl', false);
  const model = options.provider.model;
  const maxTokens = options.maxTokens ?? MAX_TOKENS;
  const promptChars = schemaBlock.length + 1_200;
  const estimateCny = estimateRepairCny(model, promptChars, repairable.length);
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
    // Missing-statement failures cannot be repaired: no query exists to send with the turn.
    if (failure.statement.trim() === '') {
      return {
        qid: failure.qid, selected: true, outcome: failure.outcome, statement: '', feedback: 'no recorded statement',
        repairedOk: false, fixed: false, reason: 'unrepairable' as const,
      };
    }
    let feedback: string;
    try {
      feedback = previewRows(await options.run(failure.statement));
    } catch (error) {
      feedback = `The engine refused the statement: ${failure.errorCode ?? failure.error ?? (error instanceof Error ? error.message : String(error))}`;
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
        qid: failure.qid, selected: true, outcome: failure.outcome, statement: failure.statement, feedback,
        repairedOk: false, fixed: false, reason: 'provider-error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const repaired = extractRepairQuery(reply);
    if (repaired === undefined) {
      return { qid: failure.qid, selected: true, outcome: failure.outcome, statement: failure.statement, feedback, repairedOk: false, fixed: false, reason: 'no-query' as const };
    }
    const orderMatters = /\border\s+by\b/i.test(failure.gold);
    try {
      const rows = await options.run(repaired);
      const predicted = rows.rows.map((row) => rows.columns.map((column) => row[column]));
      const ok = rowsAgree(predicted, failure.answer, { orderMatters }).agree;
      return {
        qid: failure.qid, selected: true, outcome: failure.outcome, statement: failure.statement, feedback, repaired,
        repairedOk: ok, fixed: ok, reason: ok ? ('fixed' as const) : ('wrong' as const),
      };
    } catch (error) {
      return {
        qid: failure.qid, selected: true, outcome: failure.outcome, statement: failure.statement, feedback, repaired,
        repairedOk: false, fixed: false, reason: 'engine-error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  const sorted = cases.slice().sort((left, right) => left.qid.localeCompare(right.qid));
  const fixed = sorted.filter((item) => item.fixed).length;
  // The model was priced before the first call, so the same price table prices the measured bill.
  const measured = roundFour(billOf(model, tokens) as number);
  const allowed = measured <= capCny + 1e-9;
  const log = options.log ?? (() => undefined);
  log(`${options.graph}: ${options.stage} ${String(fixed)}/${String(selected.length)} fixed, failures ${String(actualFailing)}, cost ${formatYuan(measured)}`);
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
      fullBarFixes: FULL_BAR_FIXES,
      sliceMinFixes: SLICE_MIN_FIXES,
    },
    replay: {
      before: replay.before,
      after: replay.after,
      gained: replay.gained.length,
      lost: replay.lost.length,
    },
    expectedFailures: expected,
    actualFailures: actualFailing,
    repairableFailures: repairable.length,
    selected: selected.length,
    fixed,
    fixedBefore: sorted.filter((item) => item.reason === 'fixed' && item.outcome === 'passed').length,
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

export interface MergedRepairReport {
  readonly stage: StageName;
  readonly graphs: readonly string[];
  readonly mechanism: string;
  readonly total: number;
  readonly baselinePassed: number;
  readonly selected: number;
  readonly repairable: number;
  readonly fixed: number;
  readonly accuracy: number;
  readonly sotaAccuracy: number;
  readonly fullBarFixes: number;
  readonly sliceMinFixes: number;
  readonly verdict: 'cleared' | 'not-cleared' | 'not-supported';
  readonly reasons: readonly string[];
  readonly costCny: number | null;
  readonly perGraph: Readonly<Record<string, { readonly selected: number; readonly fixed: number; readonly failures: number }>>;
}

/** Pool the seven graph reports and apply the registered decision rule. */
export function mergeRepairReports(reports: readonly RepairGraphReport[]): MergedRepairReport {
  if (reports.length === 0) throw new RepairError('merge needs at least one graph report');
  const graphs = reports.map((report) => report.graph).sort();
  if (new Set(graphs).size !== graphs.length) throw new RepairError('merge got two reports for one graph');
  const stage = reports[0]?.stage as StageName;
  if (reports.some((report) => report.stage !== stage)) throw new RepairError('merge cannot mix slice and full stages');
  const selected = reports.reduce((sum, report) => sum + report.selected, 0);
  const repairable = reports.reduce((sum, report) => sum + report.repairableFailures, 0);
  const fixed = reports.reduce((sum, report) => sum + report.fixed, 0);
  const baselinePassed = reports.reduce((sum, report) => sum + report.replay.after.passed, 0);
  const total = reports.reduce((sum, report) => sum + report.replay.after.total, 0);
  const costValues = reports.map((report) => report.costCny);
  const costCny = costValues.some((value) => value === null)
    ? null
    : roundFour(costValues.reduce<number>((sum, value) => sum + (value as number), 0));
  const reasons: string[] = [];
  let verdict: MergedRepairReport['verdict'];
  if (costCny === null) reasons.push('cost is unpriced, so the stage cap cannot be checked');
  else if (costCny > REGISTRATION.stageCapsCny[stage]) {
    reasons.push(`total cost ${formatYuan(costCny)} exceeds the ${formatYuan(REGISTRATION.stageCapsCny[stage])} stage cap`);
  }
  if (reports.some((report) => !report.gate.allowed)) reasons.push('at least one graph report did not allow its measured cost');
  if (stage === 'slice') {
    if (selected !== SLICE_SIZE) reasons.push(`slice selected ${String(selected)} failures, expected ${String(SLICE_SIZE)}`);
    if (fixed < SLICE_MIN_FIXES) reasons.push(`fixed ${String(fixed)} of ${String(selected)} failures, below the ${String(SLICE_MIN_FIXES)}-fix slice gate`);
    verdict = reasons.length === 0 ? 'cleared' : 'not-cleared';
  } else {
    if (total !== FULL_TOTAL) reasons.push(`full denominator is ${String(total)}, expected ${String(FULL_TOTAL)}`);
    if (baselinePassed + fixed < SOTA_CORRECT) {
      reasons.push(`repaired total ${String(baselinePassed + fixed)}/${String(total)} is below ${String(SOTA_CORRECT)} (88.50%)`);
    }
    verdict = reasons.length === 0 ? 'cleared' : 'not-supported';
  }
  return {
    stage,
    graphs,
    mechanism: MECHANISM_ID,
    total,
    baselinePassed,
    selected,
    repairable,
    fixed,
    accuracy: total === 0 ? 0 : roundFour(((baselinePassed + fixed) / total) * 100),
    sotaAccuracy: 88.5,
    fullBarFixes: FULL_BAR_FIXES,
    sliceMinFixes: SLICE_MIN_FIXES,
    verdict,
    reasons,
    costCny,
    perGraph: Object.fromEntries(reports.map((report) => [
      report.graph,
      { selected: report.selected, fixed: report.fixed, failures: report.actualFailures },
    ])),
  };
}

/**
 * Read the merged slice report a full stage is dispatched against and refuse unless it cleared.
 *
 * The slice gate is only a gate if the full stage reads the artifact the slice stage wrote: a
 * boolean flag passed by hand is a claim, while the file carries the selected count and fixed
 * count the merge computed. The fields are re-checked here rather than trusting `verdict` alone,
 * so a hand-edited verdict without the counts cannot open the full stage.
 */
export function requireClearedSliceReport(path: string): MergedRepairReport {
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
  const report = parsed as Partial<MergedRepairReport>;
  if (report.stage !== 'slice') throw new RepairError(`slice report ${path} is for stage ${String(report.stage)}, not slice`);
  if (report.verdict !== 'cleared') throw new RepairError(`slice report ${path} did not clear the slice gate (verdict ${String(report.verdict)})`);
  if (report.selected !== SLICE_SIZE) throw new RepairError(`slice report ${path} selected ${String(report.selected)} failures, expected ${String(SLICE_SIZE)}`);
  if (typeof report.fixed !== 'number' || report.fixed < SLICE_MIN_FIXES) {
    throw new RepairError(`slice report ${path} fixed ${String(report.fixed)} failures, below ${String(SLICE_MIN_FIXES)}`);
  }
  return report as MergedRepairReport;
}

export type RepairArgs =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly stage: StageName;
    readonly baseline: string;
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

export function parseArgs(argv: readonly string[]): RepairArgs {
  let stage: string | undefined;
  let graph: string | undefined;
  let baseline: string | undefined;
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
      case '--baseline':
        baseline = nextValue(argv, index, flag);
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
      case '--merge':
        merge = nextValue(argv, index, flag);
        index += 1;
        break;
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
  if (!(Object.keys(EXPECTED_FAILURES) as string[]).includes(graph)) {
    throw new RepairError(`--graph must be one of ${Object.keys(EXPECTED_FAILURES).join(', ')}, got ${graph}`);
  }
  if (baseline === undefined || corpus === undefined || schema === undefined) {
    throw new RepairError('--baseline, --corpus and --schema are required');
  }
  return {
    kind: 'graph',
    graph: graph as CypherBenchGraph,
    stage: stageName,
    baseline,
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

export interface RepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly provider?: LlmProvider;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
  /** Test seam for a fixture with fewer questions than the frozen corpus; absent uses the register. */
  readonly expectedFailures?: Readonly<Record<CypherBenchGraph, number>>;
  /** Test seam for a store that answers without a database; absent opens Neo4j or the KG fixture. */
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: RepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  if (argv[0] === '--check-slice') {
    const path = argv[1];
    if (path === undefined || path.startsWith('--') || argv.length > 2) {
      throw new RepairError('--check-slice takes exactly one report path');
    }
    const report = requireClearedSliceReport(path);
    log(`slice report cleared: fixed ${String(report.fixed)}/${String(report.selected)} failures`);
    return 0;
  }
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as RepairGraphReport);
    const merged = mergeRepairReports(reports);
    writeReport(args.out, merged);
    log(`${merged.stage}: fixed ${String(merged.fixed)}/${String(merged.selected)} (${merged.accuracy.toFixed(2)}% full projection), verdict ${merged.verdict}`);
    return 0;
  }
  const env = deps.env ?? process.env;
  const logLine = deps.log ?? ((line: string) => console.log(line));
  let close: (() => Promise<void>) | undefined;
  let run = deps.run;
  if (run === undefined) {
    const store = await (deps.openStore ?? openStore)(argv, env, logLine);
    if (store === undefined) throw new RepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const provider = deps.provider ?? providerFromEnv(env, llmTargetFromEnv(env).model);
    const report = await repairGraph({
      graph: args.graph,
      stage: args.stage,
      baselinePath: args.baseline,
      corpusPath: args.corpus,
      schemaPath: args.schema,
      run,
      provider,
      concurrency: args.concurrency,
      ...(args.capCny === undefined ? {} : { capCny: args.capCny }),
      ...(deps.log === undefined ? {} : { log: deps.log }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.expectedFailures === undefined ? {} : { expectedFailures: deps.expectedFailures }),
      ...(args.sliceReportPath === undefined ? {} : { sliceReportPath: args.sliceReportPath }),
    });
    writeReport(args.out, report);
    return report.gate.allowed ? 0 : 3;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: RepairDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
