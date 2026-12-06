/**
 * Credentialed producer for the DPC and APEX-SQL replications.
 *
 * This is the model-driven half that the two readouts deliberately left out. It
 * turns a question set into the artifacts those readouts score:
 *
 * - DPC: for each question draw N SQL candidates from an injected provider,
 *   execute each against the real database through an injected executor, capture
 *   the **real result rows**, judge each against gold, and pair them with an
 *   independent "second paradigm" reference supplied by an injected function.
 * - APEX: run the bounded Explore/Refine/SQL/Confirm loop over the same provider
 *   and executor, execute the synthesized candidate, and record a scored trace.
 *
 * Everything that can be decided without a credential is a pure function, and
 * every side effect (model calls, SQL execution) is injected. That is why this
 * file is covered end to end by real in-process providers and executors, with no
 * mock of our own code, and why nothing here names an LLM vendor: the workflow
 * owns the credential and the provider, exactly as it does for every other arm.
 *
 * A question whose reference paradigm returns no rows is skipped rather than
 * scored — an empty reference is not an independent answer, and scoring against
 * it would manufacture a signal. A candidate that fails to execute is dropped;
 * only statements that really ran reach the artifact.
 */
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { explore, renderSchemaCard } from '@agentix-e/nl2charts-ai';
import type { ExploreStep } from '@agentix-e/nl2charts-ai';
import { judgeOfficial } from '@agentix-e/nl2charts-devkit';
import { buildSchema } from './data.js';
import type { BirdQuestion, BirdTable } from './data.js';
import type { DpcArtifact, DpcCandidate, DpcCase, DpcReferenceSource } from './dpc.js';
import type { ApexArtifact, ApexTrace } from './apex.js';

/** One question the producer must turn into candidates and a trace. */
export interface ProduceQuestion {
  readonly id: string;
  readonly db: string;
  readonly question: string;
  readonly evidence: string;
  readonly schema: string;
  readonly goldSql: string;
  readonly goldRows: readonly (readonly unknown[])[];
}

/** The executor shape the producer needs — a subset of the benchmark Oracle. */
export interface ProduceExecuteResult {
  readonly ok: boolean;
  readonly rows: readonly (readonly unknown[])[];
  readonly columns?: readonly string[];
}

export type ProduceExecutor = (db: string, sql: string) => Promise<ProduceExecuteResult>;

/** The independent second paradigm: rows computed without the candidate SQL. */
export type ProduceReference = (question: ProduceQuestion) => Promise<readonly (readonly unknown[])[]>;

/** Strip a markdown fence and return the statement; empty when no statement is present. */
export function extractSql(reply: string): string {
  const fenced = /```(?:sql)?\s*([\s\S]*?)```/i.exec(reply);
  const raw = fenced === null ? reply : fenced[1] ?? '';
  const line = raw
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0 && !part.startsWith('--'));
  if (line === undefined) return '';
  if (!/\bselect\b|^\s*with\b/i.test(line)) return '';
  return line.trim();
}

/** The prompt that asks for one SQL candidate, grounded in schema and evidence. */
export function buildSqlCandidatePrompt(question: ProduceQuestion): string {
  const lines = [
    'You write one SQLite statement that answers the question. Return only the SQL.',
    `Database: ${question.db}`,
    `Schema: ${question.schema}`,
  ];
  if (question.evidence.length > 0) lines.push(`Evidence: ${question.evidence}`);
  lines.push(`Question: ${question.question}`, 'SQL:');
  return lines.join('\n');
}

/**
 * Map BIRD questions and their table descriptors into producer inputs.
 *
 * A question with no gold result is skipped: it cannot be judged and would put a
 * candidate into the artifact with no correct/incorrect answer behind it. A
 * positive `limit` takes the first N eligible questions, which is how a dispatch
 * prices a small sample before committing to a whole split.
 */
export function toProduceQuestions(
  rows: readonly BirdQuestion[],
  tables: ReadonlyMap<string, BirdTable>,
  gold: ReadonlyMap<number, readonly (readonly unknown[])[]>,
  limit = 0,
): ProduceQuestion[] {
  const out: ProduceQuestion[] = [];
  for (const row of rows) {
    const goldRows = gold.get(row.question_id);
    if (goldRows === undefined) continue;
    const table = tables.get(row.db_id);
    const schema = table === undefined
      ? ''
      : renderSchemaCard(buildSchema(table, new Map(), { withNotes: false }));
    out.push({
      id: String(row.question_id),
      db: row.db_id,
      question: row.question,
      evidence: row.evidence,
      schema,
      goldSql: row.SQL,
      goldRows,
    });
    if (limit > 0 && out.length >= limit) break;
  }
  return out;
}

/** True when two executed row sets are equal under the benchmark's official judge. */
export function judgeRows(
  gold: readonly (readonly unknown[])[],
  rows: readonly (readonly unknown[])[],
): boolean {
  return judgeOfficial(gold, rows) === 'match';
}

/**
 * Temperature for candidate `index` (0-based).
 *
 * The first draw is the shipped arm's deterministic answer (temperature 0). Later
 * draws are progressively hotter so the pool is genuinely diverse: drawing N
 * candidates from one prompt at temperature 0 returns the same statement N times,
 * which gives a training-free consistency selector nothing to choose from. The
 * ceiling of 1.0 keeps the request sane for any candidate count.
 */
export function candidateTemperature(index: number): number {
  return Math.min(0.4 * index, 1);
}

async function drawCandidate(
  question: ProduceQuestion,
  provider: LlmProvider,
  execute: ProduceExecutor,
  temperature: number,
): Promise<DpcCandidate | null> {
  const reply = await provider.complete({
    messages: [
      { role: 'system', content: buildSqlCandidatePrompt(question) },
      { role: 'user', content: question.question },
    ],
    temperature,
    purpose: 'generate',
  });
  const sql = extractSql(reply.text);
  if (sql.length === 0) return null;
  const result = await execute(question.db, sql);
  if (!result.ok) return null;
  return { sql, rows: result.rows, correct: judgeRows(question.goldRows, result.rows) };
}

export interface ProduceDpcOptions {
  readonly questions: readonly ProduceQuestion[];
  readonly provider: LlmProvider;
  readonly execute: ProduceExecutor;
  readonly reference: ProduceReference;
  readonly candidatesPerQuestion: number;
  readonly recordedAt: string;
  readonly dataset?: string;
  /** Where the injected reference came from; recorded so the readout can label its credibility. */
  readonly referenceSource?: DpcReferenceSource;
}

/** Build a DPC artifact whose candidates carry rows that really executed. */
export async function produceDpcArtifact(options: ProduceDpcOptions): Promise<DpcArtifact> {
  if (options.candidatesPerQuestion < 1) {
    throw new Error('produceDpcArtifact needs candidatesPerQuestion >= 1');
  }
  const cases: DpcCase[] = [];
  for (const question of options.questions) {
    const reference = await options.reference(question);
    if (reference.length === 0) continue;
    const candidates: DpcCandidate[] = [];
    for (let index = 0; index < options.candidatesPerQuestion; index += 1) {
      const candidate = await drawCandidate(question, options.provider, options.execute, candidateTemperature(index));
      if (candidate !== null) candidates.push(candidate);
    }
    if (candidates.length === 0) continue;
    cases.push({
      id: question.id,
      reference,
      candidates,
      shipped: candidates[0]!.sql,
    });
  }
  return {
    kind: 'bird-dpc',
    dataset: options.dataset ?? 'bird-minidev',
    recordedAt: options.recordedAt,
    cases,
    ...(options.referenceSource === undefined ? {} : { referenceSource: options.referenceSource }),
  };
}

export interface ProduceApexOptions {
  readonly questions: readonly ProduceQuestion[];
  readonly provider: LlmProvider;
  readonly execute: ProduceExecutor;
  readonly maxSteps: number;
  readonly recordedAt: string;
  readonly dataset?: string;
  /** Opt-in convergence lever; forwarded to the exploration loop. Off by default. */
  readonly budgetHint?: boolean;
}

/** Render executed rows compactly for the exploration loop's observation. */
function renderObservation(rows: readonly (readonly unknown[])[]): string {
  const preview = rows.slice(0, 20).map((row) => row.join(' | '));
  const extra = rows.length > 20 ? ` (+${String(rows.length - 20)} more)` : '';
  return `${preview.join('\n')}${extra}`;
}

/** Build an APEX artifact whose traces come from a bounded real exploration loop. */
export async function produceApexArtifact(options: ProduceApexOptions): Promise<ApexArtifact> {
  const traces: ApexTrace[] = [];
  for (const question of options.questions) {
    // Shipped baseline: one direct statement, the same thing the product sends.
    const shipped = await drawCandidate(question, options.provider, options.execute, 0);
    const result = await explore({
      question: question.question,
      provider: options.provider,
      execute: async (sql) => {
        const executed = await options.execute(question.db, sql);
        return {
          sql,
          rows: executed.rows,
          text: renderObservation(executed.rows),
        };
      },
      maxSteps: options.maxSteps,
      budgetHint: options.budgetHint,
    });
    const candidateSql = extractSql(result.sql);
    let correct = false;
    if (candidateSql.length > 0) {
      const executed = await options.execute(question.db, candidateSql);
      if (executed.ok) correct = judgeRows(question.goldRows, executed.rows);
    }
    const actions: string[] = result.steps.map((step: ExploreStep) => step.action);
    traces.push({
      id: question.id,
      actions,
      confirmed: result.confirmed,
      reason: result.reason,
      sql: candidateSql,
      correct,
      shippedCorrect: shipped === null ? false : shipped.correct,
      steps: result.steps.length,
    });
  }
  return {
    kind: 'bird-apex',
    dataset: options.dataset ?? 'bird-minidev',
    recordedAt: options.recordedAt,
    traces,
  };
}
