/**
 * The usability parity protocol: same data, same questions, one ledger.
 *
 * The two usability readings (`eval/ux/readings.ts`, `eval/ux/live.ts`) measure this product's MCP
 * host. They do not, on their own, say how it stands beside another assistant such as Grafana's,
 * because a comparison has to agree on the database, the question set, the model, the turn budget
 * and the definition of every counter before two numbers can be subtracted. This module is that
 * agreement, and the claim gate that keeps an unpaired number from being read as a win:
 *
 * - **Fingerprint** — a SHA-256 of the fixture SQL and of the question set (NL text, gold value and
 *   follow-up link), plus the dataset, model and turn budget. Two arms are comparable only when
 *   their fingerprints and their latency basis are identical.
 * - **Ledger** — six metrics with one definition each: answer correctness (the deterministic gold
 *   judge), steps, tool calls, retries, failure paths (question paths plus the five deterministic
 *   protocol probes) and per-question latency (median and nearest-rank p95). A live model arm
 *   records end-to-end latency; the offline scripted arm records harness-only latency, and the two
 *   bases are never mixed.
 * - **Arm reading** — one canonical JSON object per arm. `validateArmReading` checks every record
 *   and recomputes the summary from the records, so a receipt whose summary drifts from its
 *   questions is refused rather than compared.
 * - **Claim gate** — `compareArms` reports deltas and an eligibility verdict but never sets
 *   `claim` above `none`. A run earns `eligible: true` only after the minimum number of runs per
 *   arm and with every dimension non-inferior and at least one strictly better; promoting an
 *   eligible comparison to a public claim remains a separate, reviewed step.
 *
 * The offline arm is collected through the real MCP host with a deterministic scripted endpoint
 * (zero network calls, zero cost) so the protocol and its fixture can be tested and archived
 * without a key. A reference arm is supplied as a receipt written by the same schema; when none is
 * supplied the comparison is `not-comparable` with the reason `reference-arm-absent` and no
 * superiority is claimed.
 *
 *   pnpm bench:ux:parity [--dataset ux-orders|ux-tickets] [--reference receipt.json] [--out path]
 *   pnpm bench:ux:parity --from-live eval/out/ux-live.json --dataset ux-orders --max-turns 6 --out eval/out/ux-parity-arm.json
 *   pnpm bench:ux:parity --from-arms a.json,b.json,c.json --dataset ux-orders --out eval/out/ux-parity-multi.json
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { runIfEntry } from '../graph/entry.js';
import { DEFAULT_MAX_TURNS, runLiveReading } from './live.js';
import type { LiveReading } from './live.js';
import { FIXTURE_SQL, QUESTIONS, TICKET_FIXTURE_SQL, TICKET_QUESTIONS, median } from './readings.js';
import type { HostModel, Outcome, QuestionSpec, UxDataset } from './readings.js';
import { judgeAnswer, judgeAnswerV1 } from './gold.js';
import type { AnswerVerdict, GoldSpec } from './gold.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

/**
 * Version of the protocol contract; any change to a digest, field or metric definition bumps it.
 * Version 2 adopts refusal judge v2 (`eval/ux/gold.ts`, round 405): receipts from version 1 keep
 * their archived verdicts and are not comparable with version-2 receipts without re-judging.
 */
export const PARITY_PROTOCOL_VERSION = 2;

/** The model name the offline scripted arm is filed under, kept apart from any real endpoint name. */
export const PARITY_MODEL = 'ux-parity-scripted';

/** Runs each arm needs before a comparison can even be eligible for review. */
export const PARITY_MINIMUM_RUNS = 3;

export const DATASETS = ['ux-orders', 'ux-tickets'] as const;
export const KINDS = ['nl2charts-mcp', 'grafana-assistant', 'other-assistant'] as const;
export const HOSTINGS = ['self-hosted', 'cloud'] as const;
export const LATENCY_BASES = ['harness-only', 'end-to-end'] as const;
const OUTCOMES: readonly Outcome[] = ['ok', 'recovered', 'failed', 'unavailable'];
const VERDICTS: readonly AnswerVerdict[] = ['correct', 'incorrect', 'unanswered'];

export type ParityArmKind = (typeof KINDS)[number];
export type ParityHosting = (typeof HOSTINGS)[number];
export type ParityLatencyBasis = (typeof LATENCY_BASES)[number];

/** One metric with one definition, archived beside every reading so a number cannot drift from its meaning. */
export const PARITY_METRICS = [
  {
    id: 'answer-correctness',
    unit: 'percent',
    definition: 'share of questions whose answer text the deterministic gold judge (refusal rules v2) marks correct: correct / questions * 100',
  },
  {
    id: 'steps',
    unit: 'count',
    definition: 'client-visible tool exchanges after the session handshake until a terminal answer; total, median and max per question',
  },
  {
    id: 'tool-calls',
    unit: 'count',
    definition: 'tools/call requests issued by the agent across the question set',
  },
  {
    id: 'retries',
    unit: 'count',
    definition: 'tool calls after the first for the same question',
  },
  {
    id: 'failure-paths',
    unit: 'count',
    definition: 'questions ending with a non-none failure path plus deterministic protocol probes whose outcome is not ok',
  },
  {
    id: 'latency',
    unit: 'ms',
    definition: 'wall-clock milliseconds from the first agent turn to the terminal record; median (p50) and nearest-rank p95; the latency basis must match across arms',
  },
] as const;

/** What two comparable arms are pinned to before their numbers mean the same question. */
export interface ParityFingerprint {
  readonly protocolVersion: number;
  readonly dataset: UxDataset;
  readonly fixtureDigest: string;
  readonly questionDigest: string;
  readonly model: string;
  readonly maxTurns: number;
}

/** Who produced one arm, how it was served, and how its latency was measured. */
export interface ParityDescriptor {
  readonly armId: string;
  readonly kind: ParityArmKind;
  readonly hosting: ParityHosting;
  readonly product: string;
  readonly latencyBasis: ParityLatencyBasis;
  readonly runs: number;
  readonly model: string;
}

/** One answered question, in the canonical shape both arms share. */
export interface ParityQuestion {
  readonly id: string;
  readonly question: string;
  readonly outcome: Outcome;
  readonly failurePath: string;
  readonly steps: number;
  readonly toolCalls: number;
  readonly retries: number;
  readonly latencyMs: number;
  readonly verdict: AnswerVerdict;
}

/** One deterministic failure probe, kept beside the questions so failure paths stay in the reading. */
export interface ParityProbe {
  readonly id: string;
  readonly outcome: Outcome;
  readonly steps: number;
  readonly toolCalls: number;
  readonly retries: number;
}

/** The ledger of one arm, recomputed from its records and checked against the receipt. */
export interface ParitySummary {
  readonly questions: number;
  readonly correct: number;
  readonly incorrect: number;
  readonly unanswered: number;
  readonly accuracyPercent: number;
  readonly totalSteps: number;
  readonly medianSteps: number;
  readonly maxSteps: number;
  readonly totalToolCalls: number;
  readonly totalRetries: number;
  readonly failedQuestions: number;
  readonly questionsWithFailurePath: number;
  readonly probeFailures: number;
  readonly totalLatencyMs: number;
  readonly medianLatencyMs: number;
  readonly p95LatencyMs: number;
}

export interface ParityArmReading {
  readonly descriptor: ParityDescriptor;
  readonly fingerprint: ParityFingerprint;
  readonly questions: readonly ParityQuestion[];
  readonly probes: readonly ParityProbe[];
  readonly summary: ParitySummary;
}

/** Cross-run dispersion of one ledger metric, computed over the per-run summaries. */
export interface ParitySpread {
  readonly runs: number;
  readonly mean: number;
  readonly min: number;
  readonly max: number;
  readonly stdDev: number;
}

/** The per-metric ledger of several runs of the same arm, each run one receipt. */
export interface ParityMultiRunSummary {
  readonly runs: number;
  readonly questions: number;
  readonly accuracyPercent: ParitySpread;
  readonly correct: ParitySpread;
  readonly totalSteps: ParitySpread;
  readonly totalToolCalls: ParitySpread;
  readonly totalRetries: ParitySpread;
  readonly questionsWithFailurePath: ParitySpread;
  readonly probeFailures: ParitySpread;
  readonly medianLatencyMs: ParitySpread;
  readonly p95LatencyMs: ParitySpread;
}

/** Several single-run receipts of one arm, filed together so the run count and spread are inspectable. */
export interface ParityMultiRunReading {
  readonly protocolVersion: number;
  readonly descriptor: ParityDescriptor;
  readonly fingerprint: ParityFingerprint;
  readonly runs: readonly ParityArmReading[];
  readonly summary: ParityMultiRunSummary;
}

export interface ParityDeltas {
  readonly accuracyPp: number;
  readonly totalSteps: number;
  readonly toolCalls: number;
  readonly retries: number;
  readonly questionsWithFailurePath: number;
  readonly probeFailures: number;
  readonly medianLatencyMs: number;
  readonly p95LatencyMs: number;
}

export interface ParityEligibility {
  readonly eligible: boolean;
  readonly unmet: readonly string[];
}

export interface ParityComparison {
  readonly status: 'invalid' | 'not-comparable' | 'comparable';
  readonly reasons: readonly string[];
  readonly claim: 'none';
  readonly deltas?: ParityDeltas;
  readonly eligibility?: ParityEligibility;
}

export interface ParityReport {
  readonly instrument: 'ux-parity';
  readonly protocolVersion: number;
  readonly protocol: {
    readonly datasets: readonly UxDataset[];
    readonly metrics: typeof PARITY_METRICS;
    readonly minimumRuns: number;
    readonly claim: 'none';
    readonly note: string;
  };
  readonly ours: ParityArmReading;
  readonly reference: { readonly present: boolean; readonly path?: string };
  readonly comparison: ParityComparison;
}

function specsOf(dataset: UxDataset): readonly QuestionSpec[] {
  return dataset === 'ux-tickets' ? TICKET_QUESTIONS : QUESTIONS;
}

function fixtureSqlOf(dataset: UxDataset): string {
  return dataset === 'ux-tickets' ? TICKET_FIXTURE_SQL : FIXTURE_SQL;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The digest of the question set: identifiers, wording, gold values and follow-up links, in order. */
export function questionDigestOf(dataset: UxDataset): string {
  const canonical = specsOf(dataset).map((spec) => ({
    id: spec.id,
    question: spec.question,
    gold: spec.gold,
    followUpOf: spec.followUpOf ?? null,
  }));
  return sha256(JSON.stringify(canonical));
}

/** The digest of the database fixture the questions are asked against. */
export function fixtureDigestOf(dataset: UxDataset): string {
  return sha256(fixtureSqlOf(dataset));
}

/** Everything an arm must share with another before their ledgers are comparable. */
export function fingerprintOf(dataset: UxDataset, model: string, maxTurns: number = DEFAULT_MAX_TURNS): ParityFingerprint {
  return {
    protocolVersion: PARITY_PROTOCOL_VERSION,
    dataset,
    fixtureDigest: fixtureDigestOf(dataset),
    questionDigest: questionDigestOf(dataset),
    model,
    maxTurns,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function medianOf(sorted: readonly number[]): number {
  if (sorted.length === 0) return 0;
  return median(sorted);
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.max(0, Math.ceil(fraction * sorted.length) - 1);
  return sorted[index] as number;
}

/** Recompute the ledger from the records; the receipt's summary must equal this. */
export function summarizeArm(questions: readonly ParityQuestion[], probes: readonly ParityProbe[]): ParitySummary {
  const correct = questions.filter((question) => question.verdict === 'correct').length;
  const incorrect = questions.filter((question) => question.verdict === 'incorrect').length;
  const unanswered = questions.filter((question) => question.verdict === 'unanswered').length;
  const stepCounts = questions.map((question) => question.steps);
  const latencies = questions.map((question) => question.latencyMs).sort((left, right) => left - right);
  return {
    questions: questions.length,
    correct,
    incorrect,
    unanswered,
    accuracyPercent: questions.length === 0 ? 0 : Math.round((correct / questions.length) * 10000) / 100,
    totalSteps: stepCounts.reduce((sum, value) => sum + value, 0),
    medianSteps: medianOf(stepCounts),
    maxSteps: stepCounts.length === 0 ? 0 : Math.max(...stepCounts),
    totalToolCalls: questions.reduce((sum, question) => sum + question.toolCalls, 0),
    totalRetries: questions.reduce((sum, question) => sum + question.retries, 0),
    failedQuestions: questions.filter((question) => question.outcome === 'failed').length,
    questionsWithFailurePath: questions.filter((question) => question.failurePath !== 'none').length,
    probeFailures: probes.filter((probe) => probe.outcome !== 'ok').length,
    totalLatencyMs: latencies.reduce((sum, value) => sum + value, 0),
    medianLatencyMs: medianOf(latencies),
    p95LatencyMs: percentile(latencies, 0.95),
  };
}

export interface ArmFromLiveOptions {
  readonly descriptor?: Partial<Pick<ParityDescriptor, 'armId' | 'kind' | 'hosting' | 'product' | 'latencyBasis' | 'runs'>>;
  readonly maxTurns?: number;
}

/** Turn a live usability reading into a canonical arm reading under this protocol. */
export function armFromLive(reading: LiveReading, options: ArmFromLiveOptions = {}): ParityArmReading {
  const descriptor: ParityDescriptor = {
    armId: 'nl2charts-mcp',
    kind: 'nl2charts-mcp',
    hosting: 'self-hosted',
    product: 'nl2charts',
    latencyBasis: 'end-to-end',
    runs: 1,
    model: reading.model,
    ...options.descriptor,
  };
  const questions: ParityQuestion[] = reading.questions.map((record) => ({
    id: record.id,
    question: record.question,
    outcome: record.outcome,
    failurePath: record.failurePath,
    steps: record.steps,
    toolCalls: record.toolCalls,
    retries: record.retries,
    latencyMs: record.latencyMs,
    verdict: record.verdict,
  }));
  const probes: ParityProbe[] = reading.probes.map((probe) => ({
    id: probe.id,
    outcome: probe.outcome,
    steps: probe.steps,
    toolCalls: probe.toolCalls,
    retries: probe.retries,
  }));
  return {
    descriptor,
    fingerprint: fingerprintOf(reading.dataset, reading.model, options.maxTurns ?? DEFAULT_MAX_TURNS),
    questions,
    probes,
    summary: summarizeArm(questions, probes),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Re-judge stored answers with the current judge; refuses a verdict that matches neither v2 nor v1. */
function rejudgeLiveReading(reading: LiveReading): LiveReading {
  const specs = specsOf(reading.dataset);
  const questions = reading.questions.map((record, index) => {
    const spec = specs[index] as QuestionSpec;
    const current = judgeAnswer(record.answer, spec.gold);
    if (record.verdict !== current && record.verdict !== judgeAnswerV1(record.answer, spec.gold)) {
      throw new Error(`live reading question ${record.id} verdict ${record.verdict} matches neither the v2 judge nor the v1 judge`);
    }
    return { ...record, verdict: current };
  });
  return { ...reading, questions };
}

/**
 * Read a live usability reading (`eval/ux/live.ts`) and file it as a canonical parity arm.
 *
 * The live artifact is shaped for the reading it describes (agent turns, provider calls, tokens),
 * not for this protocol, so it is validated here before its question and probe records are copied
 * into an arm: a malformed reading must fail at the boundary rather than become a receipt whose
 * missing question silently lowers the denominator. The latency basis stays `end-to-end` because
 * the live reading timed real provider turns; the model and the fingerprint come from the reading.
 */
export function armFromLiveReceipt(
  raw: unknown,
  maxTurns: number = DEFAULT_MAX_TURNS,
  options: { readonly rejudge?: boolean } = {},
): ParityArmReading {
  if (!isRecord(raw)) throw new Error('live reading must be an object');
  if (raw.instrument !== 'ux-live') throw new Error(`live reading instrument must be ux-live; got ${String(raw.instrument)}`);
  if (!DATASETS.includes(raw.dataset as UxDataset)) {
    throw new Error(`live reading dataset must be one of ${DATASETS.join(', ')}; got ${String(raw.dataset)}`);
  }
  if (!isNonEmptyString(raw.model)) throw new Error('live reading model must be a non-empty string');
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error(`maxTurns must be a positive integer; got ${String(maxTurns)}`);
  const errors: string[] = [];
  validateQuestions(raw.questions, raw.dataset as UxDataset, errors);
  validateProbes(raw.probes, errors);
  if (errors.length > 0) throw new Error(`live reading is not a canonical source: ${errors.join('; ')}`);
  const reading = raw as unknown as LiveReading;
  const source = options.rejudge === true ? rejudgeLiveReading(reading) : reading;
  const arm = armFromLive(source, { maxTurns });
  const armErrors = validateArmReading(arm);
  if (armErrors.length > 0) throw new Error(`converted arm is not a canonical receipt: ${armErrors.join('; ')}`);
  return arm;
}

/** The human-readable ledger of one arm, without any comparison. */
export function describeArm(arm: ParityArmReading): readonly string[] {
  const summary = arm.summary;
  return [
    `${arm.fingerprint.dataset}: ${String(summary.questions)} questions, arm ${arm.descriptor.kind} ` +
      `(${arm.descriptor.product}, ${arm.descriptor.hosting}, latency ${arm.descriptor.latencyBasis}), model ${arm.descriptor.model}`,
    `answers: correct ${String(summary.correct)}, incorrect ${String(summary.incorrect)}, unanswered ${String(summary.unanswered)} ` +
      `(${String(summary.accuracyPercent)}% of ${String(summary.questions)})`,
    `steps total ${String(summary.totalSteps)}, median ${String(summary.medianSteps)}, max ${String(summary.maxSteps)}; ` +
      `tool calls ${String(summary.totalToolCalls)}, retries ${String(summary.totalRetries)}; ` +
      `failure paths ${String(summary.questionsWithFailurePath)}, probe failures ${String(summary.probeFailures)}; ` +
      `latency median ${String(summary.medianLatencyMs)}ms p95 ${String(summary.p95LatencyMs)}ms`,
  ];
}

function isIntegerAt(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateDescriptor(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('descriptor must be an object');
    return;
  }
  if (!isNonEmptyString(value.armId)) errors.push('descriptor.armId must be a non-empty string');
  if (!KINDS.includes(value.kind as ParityArmKind)) errors.push(`descriptor.kind must be one of ${KINDS.join(', ')}`);
  if (!HOSTINGS.includes(value.hosting as ParityHosting)) errors.push(`descriptor.hosting must be one of ${HOSTINGS.join(', ')}`);
  if (!isNonEmptyString(value.product)) errors.push('descriptor.product must be a non-empty string');
  if (!LATENCY_BASES.includes(value.latencyBasis as ParityLatencyBasis)) {
    errors.push(`descriptor.latencyBasis must be one of ${LATENCY_BASES.join(', ')}`);
  }
  if (!isIntegerAt(value.runs, 1)) errors.push('descriptor.runs must be a positive integer');
  if (!isNonEmptyString(value.model)) errors.push('descriptor.model must be a non-empty string');
}

function validateFingerprint(
  value: unknown,
  descriptor: unknown,
  errors: string[],
  protocolVersion = PARITY_PROTOCOL_VERSION,
): void {
  if (!isRecord(value)) {
    errors.push('fingerprint must be an object');
    return;
  }
  if (value.protocolVersion !== protocolVersion) {
    errors.push(`fingerprint.protocolVersion must be ${protocolVersion}`);
  }
  const datasetOk = DATASETS.includes(value.dataset as UxDataset);
  if (!datasetOk) errors.push(`fingerprint.dataset must be one of ${DATASETS.join(', ')}`);
  if (isRecord(descriptor) && value.model !== descriptor.model) {
    errors.push('fingerprint.model must equal descriptor.model');
  }
  if (!isIntegerAt(value.maxTurns, 1)) errors.push('fingerprint.maxTurns must be a positive integer');
  if (datasetOk) {
    const dataset = value.dataset as UxDataset;
    if (value.fixtureDigest !== fixtureDigestOf(dataset)) {
      errors.push('fingerprint.fixtureDigest does not match the dataset fixture');
    }
    if (value.questionDigest !== questionDigestOf(dataset)) {
      errors.push('fingerprint.questionDigest does not match the dataset questions');
    }
  }
}

function validateQuestions(value: unknown, dataset: UxDataset, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('questions must be an array');
    return;
  }
  const specs = specsOf(dataset);
  if (value.length !== specs.length) {
    errors.push(`questions expected ${String(specs.length)} question(s) for ${dataset}, got ${String(value.length)}`);
  }
  for (const [index, entry] of value.entries()) {
    const label = `questions[${String(index)}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const spec = specs[index];
    if (spec !== undefined) {
      if (entry.id !== spec.id) errors.push(`${label}.id must be ${spec.id}`);
      if (entry.question !== spec.question) errors.push(`${label}.question must equal the canonical question`);
    }
    if (!OUTCOMES.includes(entry.outcome as Outcome)) errors.push(`${label}.outcome must be one of ${OUTCOMES.join(', ')}`);
    if (!isNonEmptyString(entry.failurePath)) errors.push(`${label}.failurePath must be a non-empty string`);
    if (!isIntegerAt(entry.steps, 0)) errors.push(`${label}.steps must be a non-negative integer`);
    if (!isIntegerAt(entry.toolCalls, 0)) errors.push(`${label}.toolCalls must be a non-negative integer`);
    if (!isIntegerAt(entry.retries, 0)) errors.push(`${label}.retries must be a non-negative integer`);
    if (typeof entry.latencyMs !== 'number' || !Number.isFinite(entry.latencyMs) || entry.latencyMs < 0) {
      errors.push(`${label}.latencyMs must be a finite non-negative number`);
    }
    if (!VERDICTS.includes(entry.verdict as AnswerVerdict)) errors.push(`${label}.verdict must be one of ${VERDICTS.join(', ')}`);
  }
}

function validateProbes(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('probes must be an array');
    return;
  }
  for (const [index, entry] of value.entries()) {
    const label = `probes[${String(index)}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    if (!isNonEmptyString(entry.id)) errors.push(`${label}.id must be a non-empty string`);
    if (!OUTCOMES.includes(entry.outcome as Outcome)) errors.push(`${label}.outcome must be one of ${OUTCOMES.join(', ')}`);
    if (!isIntegerAt(entry.steps, 0)) errors.push(`${label}.steps must be a non-negative integer`);
    if (!isIntegerAt(entry.toolCalls, 0)) errors.push(`${label}.toolCalls must be a non-negative integer`);
    if (!isIntegerAt(entry.retries, 0)) errors.push(`${label}.retries must be a non-negative integer`);
  }
}

/** Options for re-validating an archived receipt under the protocol version it was written for. */
export interface ValidationOptions {
  /** Protocol version the receipt is expected to declare; defaults to the current protocol. */
  readonly protocolVersion?: number;
}

/** Validate one arm receipt against the protocol and recompute its summary from its records. */
export function validateArmReading(raw: unknown, options: ValidationOptions = {}): readonly string[] {
  if (!isRecord(raw)) return ['reading must be an object'];
  const protocolVersion = options.protocolVersion ?? PARITY_PROTOCOL_VERSION;
  const errors: string[] = [];
  validateDescriptor(raw.descriptor, errors);
  validateFingerprint(raw.fingerprint, raw.descriptor, errors, protocolVersion);
  const dataset =
    isRecord(raw.fingerprint) && DATASETS.includes(raw.fingerprint.dataset as UxDataset)
      ? (raw.fingerprint.dataset as UxDataset)
      : 'ux-orders';
  validateQuestions(raw.questions, dataset, errors);
  validateProbes(raw.probes, errors);
  if (!isRecord(raw.summary)) {
    errors.push('reading.summary must be an object');
  } else if (errors.length === 0) {
    const expected = summarizeArm(raw.questions as ParityQuestion[], raw.probes as ParityProbe[]);
    if (JSON.stringify(expected) !== JSON.stringify(raw.summary)) {
      errors.push('reading.summary does not match the question records');
    }
  }
  return errors;
}

/** Compare two arms; the verdict stays `none` because promotion to a public claim is a separate step. */
export function compareArms(ours: unknown, reference?: unknown): ParityComparison {
  const ownErrors = validateArmReading(ours);
  if (ownErrors.length > 0) {
    return { status: 'invalid', reasons: ownErrors.map((error) => `ours: ${error}`), claim: 'none' };
  }
  if (reference === undefined || reference === null) {
    return { status: 'not-comparable', reasons: ['reference-arm-absent'], claim: 'none' };
  }
  const referenceErrors = validateArmReading(reference);
  if (referenceErrors.length > 0) {
    return { status: 'invalid', reasons: referenceErrors.map((error) => `reference: ${error}`), claim: 'none' };
  }
  const mine = ours as ParityArmReading;
  const theirs = reference as ParityArmReading;
  const reasons: string[] = [];
  if (mine.fingerprint.dataset !== theirs.fingerprint.dataset) reasons.push('dataset-mismatch');
  if (mine.fingerprint.model !== theirs.fingerprint.model) reasons.push('model-mismatch');
  if (mine.fingerprint.maxTurns !== theirs.fingerprint.maxTurns) reasons.push('max-turns-mismatch');
  if (mine.descriptor.latencyBasis !== theirs.descriptor.latencyBasis) reasons.push('latency-basis-mismatch');
  if (mine.probes.map((probe) => probe.id).join('\u0000') !== theirs.probes.map((probe) => probe.id).join('\u0000')) {
    reasons.push('probe-set-mismatch');
  }
  if (reasons.length > 0) return { status: 'not-comparable', reasons, claim: 'none' };

  const deltas: ParityDeltas = {
    accuracyPp: round2(mine.summary.accuracyPercent - theirs.summary.accuracyPercent),
    totalSteps: mine.summary.totalSteps - theirs.summary.totalSteps,
    toolCalls: mine.summary.totalToolCalls - theirs.summary.totalToolCalls,
    retries: mine.summary.totalRetries - theirs.summary.totalRetries,
    questionsWithFailurePath: mine.summary.questionsWithFailurePath - theirs.summary.questionsWithFailurePath,
    probeFailures: mine.summary.probeFailures - theirs.summary.probeFailures,
    medianLatencyMs: round2(mine.summary.medianLatencyMs - theirs.summary.medianLatencyMs),
    p95LatencyMs: round2(mine.summary.p95LatencyMs - theirs.summary.p95LatencyMs),
  };
  const rules: readonly { readonly id: string; readonly worse: boolean }[] = [
    { id: 'accuracy-below-reference', worse: mine.summary.accuracyPercent < theirs.summary.accuracyPercent },
    { id: 'steps-worse-than-reference', worse: mine.summary.totalSteps > theirs.summary.totalSteps },
    { id: 'tool-calls-worse-than-reference', worse: mine.summary.totalToolCalls > theirs.summary.totalToolCalls },
    { id: 'retries-worse-than-reference', worse: mine.summary.totalRetries > theirs.summary.totalRetries },
    { id: 'failure-paths-worse-than-reference', worse: mine.summary.questionsWithFailurePath > theirs.summary.questionsWithFailurePath },
    { id: 'latency-p50-worse-than-reference', worse: mine.summary.medianLatencyMs > theirs.summary.medianLatencyMs },
    { id: 'latency-p95-worse-than-reference', worse: mine.summary.p95LatencyMs > theirs.summary.p95LatencyMs },
  ];
  const better = [
    mine.summary.accuracyPercent > theirs.summary.accuracyPercent,
    mine.summary.totalSteps < theirs.summary.totalSteps,
    mine.summary.totalToolCalls < theirs.summary.totalToolCalls,
    mine.summary.totalRetries < theirs.summary.totalRetries,
    mine.summary.questionsWithFailurePath < theirs.summary.questionsWithFailurePath,
    mine.summary.probeFailures < theirs.summary.probeFailures,
    mine.summary.medianLatencyMs < theirs.summary.medianLatencyMs,
    mine.summary.p95LatencyMs < theirs.summary.p95LatencyMs,
  ];
  const unmet: string[] = [];
  if (mine.descriptor.runs < PARITY_MINIMUM_RUNS || theirs.descriptor.runs < PARITY_MINIMUM_RUNS) {
    unmet.push('runs-below-minimum');
  }
  for (const rule of rules) if (rule.worse) unmet.push(rule.id);
  if (!better.some(Boolean)) unmet.push('no-metric-better-than-reference');
  return {
    status: 'comparable',
    reasons: [],
    claim: 'none',
    deltas,
    eligibility: { eligible: unmet.length === 0, unmet },
  };
}

function spreadOf(values: readonly number[]): ParitySpread {
  const runs = values.length;
  const mean = values.reduce((sum, value) => sum + value, 0) / runs;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / runs;
  return {
    runs,
    mean: round2(mean),
    min: round2(Math.min(...values)),
    max: round2(Math.max(...values)),
    stdDev: round2(Math.sqrt(variance)),
  };
}

const SHARED_DESCRIPTOR_FIELDS = ['armId', 'kind', 'hosting', 'product', 'latencyBasis', 'model'] as const;
const FINGERPRINT_FIELDS = ['protocolVersion', 'dataset', 'fixtureDigest', 'questionDigest', 'model', 'maxTurns'] as const;

function sameValues(left: unknown, right: unknown, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    if ((left as Record<string, unknown>)[field] !== (right as Record<string, unknown>)[field]) return field;
  }
  return undefined;
}

/**
 * File several single-run receipts of one arm as a multi-run reading.
 *
 * A multi-run receipt is the unit the claim gate talks about when it says `runs`: three runs of
 * one arm under one fingerprint. Folding already-aggregated receipts would double-count, and
 * mixing two fingerprints or two descriptors would silently average two different questions, so
 * both are refused at the boundary rather than summed into a number nobody can decompose.
 */
export function aggregateArms(
  arms: readonly ParityArmReading[],
  options: ValidationOptions = {},
): ParityMultiRunReading {
  if (!Array.isArray(arms) || arms.length === 0) throw new Error('aggregateArms needs at least one arm receipt');
  for (const [index, arm] of arms.entries()) {
    const errors = validateArmReading(arm, options);
    if (errors.length > 0) throw new Error(`arm ${String(index)} is not a canonical receipt: ${errors.join('; ')}`);
    if (arm.descriptor.runs !== 1) {
      throw new Error(`arm ${String(index)} claims ${String(arm.descriptor.runs)} runs; a multi-run reading takes single-run receipts`);
    }
  }
  const first = arms[0] as ParityArmReading;
  for (const [index, arm] of arms.entries()) {
    const field = sameValues(first.fingerprint, arm.fingerprint, FINGERPRINT_FIELDS);
    if (field !== undefined) throw new Error(`arm ${String(index)} fingerprint differs from arm 0 in ${field}`);
    const described = sameValues(first.descriptor, arm.descriptor, SHARED_DESCRIPTOR_FIELDS);
    if (described !== undefined) throw new Error(`arm ${String(index)} descriptor differs from arm 0 in ${described}`);
  }
  const runs = arms.length;
  const summary: ParityMultiRunSummary = {
    runs,
    questions: first.summary.questions,
    accuracyPercent: spreadOf(arms.map((arm) => arm.summary.accuracyPercent)),
    correct: spreadOf(arms.map((arm) => arm.summary.correct)),
    totalSteps: spreadOf(arms.map((arm) => arm.summary.totalSteps)),
    totalToolCalls: spreadOf(arms.map((arm) => arm.summary.totalToolCalls)),
    totalRetries: spreadOf(arms.map((arm) => arm.summary.totalRetries)),
    questionsWithFailurePath: spreadOf(arms.map((arm) => arm.summary.questionsWithFailurePath)),
    probeFailures: spreadOf(arms.map((arm) => arm.summary.probeFailures)),
    medianLatencyMs: spreadOf(arms.map((arm) => arm.summary.medianLatencyMs)),
    p95LatencyMs: spreadOf(arms.map((arm) => arm.summary.p95LatencyMs)),
  };
  return {
    protocolVersion: PARITY_PROTOCOL_VERSION,
    descriptor: { ...first.descriptor, runs },
    fingerprint: first.fingerprint,
    runs: arms,
    summary,
  };
}

/** Validate a multi-run reading against the protocol and its own receipts. */
export function validateMultiRunReading(raw: unknown, options: ValidationOptions = {}): readonly string[] {
  if (!isRecord(raw)) return ['reading must be an object'];
  const protocolVersion = options.protocolVersion ?? PARITY_PROTOCOL_VERSION;
  const errors: string[] = [];
  if (raw.protocolVersion !== protocolVersion) {
    errors.push(`protocolVersion must be ${protocolVersion}`);
  }
  validateDescriptor(raw.descriptor, errors);
  validateFingerprint(raw.fingerprint, raw.descriptor, errors, protocolVersion);
  if (!Array.isArray(raw.runs) || raw.runs.length === 0) {
    errors.push('reading.runs must be a non-empty array');
    return errors;
  }
  for (const [index, run] of raw.runs.entries()) {
    const runErrors = validateArmReading(run, { protocolVersion });
    for (const error of runErrors) errors.push(`runs[${String(index)}]: ${error}`);
  }
  if (errors.length > 0) return errors;
  let recomputed: ParityMultiRunReading;
  try {
    recomputed = aggregateArms(raw.runs as ParityArmReading[], { protocolVersion });
  } catch (caught) {
    return [String(caught)];
  }
  const described = sameValues(recomputed.descriptor, raw.descriptor, [...SHARED_DESCRIPTOR_FIELDS, 'runs']);
  if (described !== undefined) errors.push('descriptor does not match the run receipts');
  const fingerprinted = sameValues(recomputed.fingerprint, raw.fingerprint, FINGERPRINT_FIELDS);
  if (fingerprinted !== undefined) errors.push('fingerprint does not match the run receipts');
  if (JSON.stringify(recomputed.summary) !== JSON.stringify(raw.summary)) {
    errors.push('reading.summary does not match the run receipts');
  }
  return errors;
}

/** Compare two multi-run readings by their run means; the claim gate still stays at `none`. */
export function compareMultiRun(ours: unknown, reference?: unknown): ParityComparison {
  const ownErrors = validateMultiRunReading(ours);
  if (ownErrors.length > 0) {
    return { status: 'invalid', reasons: ownErrors.map((error) => `ours: ${error}`), claim: 'none' };
  }
  if (reference === undefined || reference === null) {
    return { status: 'not-comparable', reasons: ['reference-arm-absent'], claim: 'none' };
  }
  const referenceErrors = validateMultiRunReading(reference);
  if (referenceErrors.length > 0) {
    return { status: 'invalid', reasons: referenceErrors.map((error) => `reference: ${error}`), claim: 'none' };
  }
  const mine = ours as ParityMultiRunReading;
  const theirs = reference as ParityMultiRunReading;
  const reasons: string[] = [];
  if (mine.fingerprint.dataset !== theirs.fingerprint.dataset) reasons.push('dataset-mismatch');
  if (mine.fingerprint.model !== theirs.fingerprint.model) reasons.push('model-mismatch');
  if (mine.fingerprint.maxTurns !== theirs.fingerprint.maxTurns) reasons.push('max-turns-mismatch');
  if (mine.descriptor.latencyBasis !== theirs.descriptor.latencyBasis) reasons.push('latency-basis-mismatch');
  const mineProbes = (mine.runs[0] as ParityArmReading).probes.map((probe) => probe.id).join('\u0000');
  const theirsProbes = (theirs.runs[0] as ParityArmReading).probes.map((probe) => probe.id).join('\u0000');
  if (mineProbes !== theirsProbes) reasons.push('probe-set-mismatch');
  if (reasons.length > 0) return { status: 'not-comparable', reasons, claim: 'none' };

  const oursMean = mine.summary;
  const theirsMean = theirs.summary;
  const deltas: ParityDeltas = {
    accuracyPp: round2(oursMean.accuracyPercent.mean - theirsMean.accuracyPercent.mean),
    totalSteps: round2(oursMean.totalSteps.mean - theirsMean.totalSteps.mean),
    toolCalls: round2(oursMean.totalToolCalls.mean - theirsMean.totalToolCalls.mean),
    retries: round2(oursMean.totalRetries.mean - theirsMean.totalRetries.mean),
    questionsWithFailurePath: round2(
      oursMean.questionsWithFailurePath.mean - theirsMean.questionsWithFailurePath.mean,
    ),
    probeFailures: round2(oursMean.probeFailures.mean - theirsMean.probeFailures.mean),
    medianLatencyMs: round2(oursMean.medianLatencyMs.mean - theirsMean.medianLatencyMs.mean),
    p95LatencyMs: round2(oursMean.p95LatencyMs.mean - theirsMean.p95LatencyMs.mean),
  };
  const rules: readonly { readonly id: string; readonly worse: boolean }[] = [
    { id: 'accuracy-below-reference', worse: oursMean.accuracyPercent.mean < theirsMean.accuracyPercent.mean },
    { id: 'steps-worse-than-reference', worse: oursMean.totalSteps.mean > theirsMean.totalSteps.mean },
    { id: 'tool-calls-worse-than-reference', worse: oursMean.totalToolCalls.mean > theirsMean.totalToolCalls.mean },
    { id: 'retries-worse-than-reference', worse: oursMean.totalRetries.mean > theirsMean.totalRetries.mean },
    {
      id: 'failure-paths-worse-than-reference',
      worse: oursMean.questionsWithFailurePath.mean > theirsMean.questionsWithFailurePath.mean,
    },
    {
      id: 'latency-p50-worse-than-reference',
      worse: oursMean.medianLatencyMs.mean > theirsMean.medianLatencyMs.mean,
    },
    { id: 'latency-p95-worse-than-reference', worse: oursMean.p95LatencyMs.mean > theirsMean.p95LatencyMs.mean },
  ];
  const better = [
    oursMean.accuracyPercent.mean > theirsMean.accuracyPercent.mean,
    oursMean.totalSteps.mean < theirsMean.totalSteps.mean,
    oursMean.totalToolCalls.mean < theirsMean.totalToolCalls.mean,
    oursMean.totalRetries.mean < theirsMean.totalRetries.mean,
    oursMean.questionsWithFailurePath.mean < theirsMean.questionsWithFailurePath.mean,
    oursMean.probeFailures.mean < theirsMean.probeFailures.mean,
    oursMean.medianLatencyMs.mean < theirsMean.medianLatencyMs.mean,
    oursMean.p95LatencyMs.mean < theirsMean.p95LatencyMs.mean,
  ];
  const unmet: string[] = [];
  if (mine.summary.runs < PARITY_MINIMUM_RUNS || theirs.summary.runs < PARITY_MINIMUM_RUNS) {
    unmet.push('runs-below-minimum');
  }
  for (const rule of rules) if (rule.worse) unmet.push(rule.id);
  if (!better.some(Boolean)) unmet.push('no-metric-better-than-reference');
  return { status: 'comparable', reasons: [], claim: 'none', deltas, eligibility: { eligible: unmet.length === 0, unmet } };
}

/** The human-readable ledger of a multi-run reading, without any comparison. */
export function describeMultiRun(reading: ParityMultiRunReading): readonly string[] {
  const summary = reading.summary;
  const spread = (label: string, value: ParitySpread, unit = ''): string =>
    `${label} mean ${String(value.mean)}${unit} sd ${String(value.stdDev)} (min ${String(value.min)}, max ${String(value.max)})`;
  return [
    `${reading.fingerprint.dataset}: ${String(summary.runs)} runs x ${String(summary.questions)} questions, arm ` +
      `${reading.descriptor.kind} (${reading.descriptor.product}, ${reading.descriptor.hosting}, ` +
      `latency ${reading.descriptor.latencyBasis}), model ${reading.descriptor.model}`,
    `${spread('accuracy', summary.accuracyPercent, '%')}; ${spread('correct', summary.correct)}`,
    `${spread('steps', summary.totalSteps)}; ${spread('tool calls', summary.totalToolCalls)}; ` +
      `${spread('retries', summary.totalRetries)}; ${spread('failure paths', summary.questionsWithFailurePath)}; ` +
      `${spread('probe failures', summary.probeFailures)}; ${spread('latency median', summary.medianLatencyMs, 'ms')}; ` +
      `${spread('p95', summary.p95LatencyMs, 'ms')}`,
  ];
}

function goldAnswer(gold: GoldSpec): string {
  switch (gold.kind) {
    case 'numbers':
      return `The answer is ${gold.values.join(', ')}.`;
    case 'pairs':
      return gold.pairs.map((pair) => `${pair.label} ${String(pair.value)}`).join(', ');
    case 'labels':
      return gold.labels.join(', ');
    case 'refusal':
      return `There is no column named ${gold.column}; it does not exist.`;
  }
}

/**
 * Collect this product's arm with a deterministic scripted endpoint through the real MCP host.
 *
 * Zero network calls and zero cost; the latency it records is harness-only and the descriptor says
 * so. An external receipt collected under the same fingerprint and latency basis is the only way
 * the comparison leaves `not-comparable`.
 */
export async function collectOfflineArm(dataset: UxDataset = 'ux-orders', maxTurns: number = DEFAULT_MAX_TURNS): Promise<ParityArmReading> {
  const steps: string[] = [];
  for (const spec of specsOf(dataset)) {
    steps.push(JSON.stringify({ tool: 'ask_question', arguments: { question: spec.question } }));
    steps.push(JSON.stringify({ answer: goldAnswer(spec.gold) }));
  }
  let turn = 0;
  const agent: LlmProvider = {
    id: 'ux-parity-agent',
    model: PARITY_MODEL,
    complete: async () => {
      const text = steps[Math.min(turn, steps.length - 1)] as string;
      turn += 1;
      return { text, model: PARITY_MODEL };
    },
  };
  const host: HostModel = {
    modelName: 'ux-parity-host',
    apiKey: 'offline-scripted',
    provider: {
      id: 'ux-parity-host',
      model: 'ux-parity-host',
      complete: async () => ({ text: 'SELECT 1 AS n', model: 'ux-parity-host' }),
    },
  };
  const reading = await runLiveReading(
    { baseUrl: 'http://ux.instrument/v1', model: PARITY_MODEL, apiKey: 'offline-scripted', maxTurns, dataset },
    { agent, host },
  );
  return armFromLive(reading, {
    maxTurns,
    descriptor: {
      armId: 'nl2charts-mcp',
      kind: 'nl2charts-mcp',
      hosting: 'self-hosted',
      product: 'nl2charts',
      latencyBasis: 'harness-only',
      runs: 1,
    },
  });
}

export interface ParityRunOptions {
  readonly dataset?: UxDataset;
  readonly referencePath?: string;
  readonly maxTurns?: number;
}

function readReference(path: string): { readonly raw?: unknown; readonly error?: string } {
  try {
    return { raw: JSON.parse(readFileSync(path, 'utf8')) as unknown };
  } catch (error) {
    return { error: String(error) };
  }
}

/** Collect the offline arm, read an optional reference receipt, and compare under the protocol. */
export async function runParity(options: ParityRunOptions = {}): Promise<ParityReport> {
  const dataset = options.dataset ?? 'ux-orders';
  const ours = await collectOfflineArm(dataset, options.maxTurns ?? DEFAULT_MAX_TURNS);
  let referenceInfo: { readonly present: boolean; readonly path?: string } = { present: false };
  let comparison: ParityComparison;
  if (options.referencePath === undefined) {
    comparison = compareArms(ours);
  } else {
    referenceInfo = { present: true, path: options.referencePath };
    const read = readReference(options.referencePath);
    comparison =
      read.error === undefined
        ? compareArms(ours, read.raw)
        : { status: 'invalid', reasons: [`reference: ${read.error}`], claim: 'none' };
  }
  return {
    instrument: 'ux-parity',
    protocolVersion: PARITY_PROTOCOL_VERSION,
    protocol: {
      datasets: DATASETS,
      metrics: PARITY_METRICS,
      minimumRuns: PARITY_MINIMUM_RUNS,
      claim: 'none',
      note: 'The protocol defines the comparison; it never asserts superiority. A public claim requires a reviewed promotion of an eligible comparison.',
    },
    ours,
    reference: referenceInfo,
    comparison,
  };
}

function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${String(value)}`;
}

/** Human-readable lines for one parity report. */
export function describeParity(report: ParityReport): readonly string[] {
  const { ours, comparison } = report;
  const summary = ours.summary;
  const lines = [
    `${ours.fingerprint.dataset}: ${String(summary.questions)} questions, arm ${ours.descriptor.kind} ` +
      `(${ours.descriptor.product}, ${ours.descriptor.hosting}, latency ${ours.descriptor.latencyBasis}), model ${ours.descriptor.model}`,
    `answers: correct ${String(summary.correct)}, incorrect ${String(summary.incorrect)}, unanswered ${String(summary.unanswered)} ` +
      `(${String(summary.accuracyPercent)}% of ${String(summary.questions)})`,
    `steps total ${String(summary.totalSteps)}, median ${String(summary.medianSteps)}, max ${String(summary.maxSteps)}; ` +
      `tool calls ${String(summary.totalToolCalls)}, retries ${String(summary.totalRetries)}; ` +
      `failure paths ${String(summary.questionsWithFailurePath)}, probe failures ${String(summary.probeFailures)}; ` +
      `latency median ${String(summary.medianLatencyMs)}ms p95 ${String(summary.p95LatencyMs)}ms`,
  ];
  if (comparison.status === 'comparable' && comparison.deltas !== undefined) {
    const deltas = comparison.deltas;
    const eligibility = comparison.eligibility;
    const unmet = eligibility === undefined || eligibility.unmet.length === 0 ? '' : ` (${eligibility.unmet.join(', ')})`;
    lines.push(
      `comparison: comparable; accuracy ${signed(deltas.accuracyPp)}pp, steps ${signed(deltas.totalSteps)}, ` +
        `tool calls ${signed(deltas.toolCalls)}, retries ${signed(deltas.retries)}, ` +
        `failure paths ${signed(deltas.questionsWithFailurePath)}, latency median ${signed(deltas.medianLatencyMs)}ms ` +
        `p95 ${signed(deltas.p95LatencyMs)}ms; eligible ${eligibility?.eligible === true ? 'yes' : 'no'}${unmet}; claim ${comparison.claim}`,
    );
  } else {
    lines.push(`comparison: ${comparison.status} (${comparison.reasons.join(', ')}); claim: ${comparison.claim}`);
  }
  return lines;
}

export interface ParityOptions {
  readonly out: string;
  readonly dataset: UxDataset;
  readonly reference?: string;
  /** A live usability reading to file as a canonical arm receipt instead of running the offline arm. */
  readonly fromLive?: string;
  /** Single-run arm receipts to file as one multi-run reading (comma-separated paths). */
  readonly fromArms?: readonly string[];
  /** Agent turns the reading allowed; carried into the fingerprint (default 6, matching live.ts). */
  readonly maxTurns?: number;
  /** With `fromLive`: re-judge stored answers with the current judge (migrates v1 readings to v2). */
  readonly rejudge?: boolean;
}

export function parseArgs(argv: readonly string[]): ParityOptions {
  const takesValue = new Set(['--out', '--dataset', '--reference', '--from-live', '--from-arms', '--max-turns']);
  let out = join(ROOT, 'eval/out/ux-parity.json');
  let dataset: UxDataset = 'ux-orders';
  let reference: string | undefined;
  let fromLive: string | undefined;
  let fromArms: string[] | undefined;
  let maxTurns: number | undefined;
  let rejudge = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === '--rejudge') {
      rejudge = true;
      continue;
    }
    if (!takesValue.has(token)) {
      throw new Error(
        `unrecognized argument ${token}: this harness takes --out, --dataset, --reference, --from-live, --from-arms, --max-turns and --rejudge`,
      );
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--out') out = value;
    else if (token === '--dataset') {
      if (!DATASETS.includes(value as UxDataset)) {
        throw new Error(`--dataset must be one of ${DATASETS.join(', ')}; got "${value}"`);
      }
      dataset = value as UxDataset;
    } else if (token === '--from-live') fromLive = value;
    else if (token === '--from-arms') {
      const paths = value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
      if (paths.length === 0) throw new Error('--from-arms needs at least one receipt path');
      fromArms = paths;
    } else if (token === '--max-turns') {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--max-turns needs a positive integer; got "${value}"`);
      maxTurns = parsed;
    } else reference = value;
    index += 1;
  }
  if (fromLive !== undefined && fromArms !== undefined) {
    throw new Error('--from-live and --from-arms are alternatives; pass one of them');
  }
  if (rejudge && fromLive === undefined) {
    throw new Error('--rejudge is only valid with --from-live');
  }
  return {
    out,
    dataset,
    ...(reference === undefined ? {} : { reference }),
    ...(fromLive === undefined ? {} : { fromLive }),
    ...(fromArms === undefined ? {} : { fromArms }),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(rejudge ? { rejudge: true } : {}),
  };
}

export interface ParityMainDeps {
  readonly log?: (line: string) => void;
  readonly reading?: (options: ParityRunOptions) => Promise<ParityReport>;
}

export async function main(argv: readonly string[] = process.argv.slice(2), deps: ParityMainDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  if (options.fromLive !== undefined) {
    const raw = JSON.parse(readFileSync(options.fromLive, 'utf8')) as unknown;
    const arm = armFromLiveReceipt(raw, options.maxTurns ?? DEFAULT_MAX_TURNS, { rejudge: options.rejudge === true });
    if (arm.fingerprint.dataset !== options.dataset) {
      throw new Error(
        `--dataset ${options.dataset} does not match the live reading dataset ${arm.fingerprint.dataset}; pass the matching --dataset`,
      );
    }
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(arm, null, 2)}\n`);
    for (const line of describeArm(arm)) log(line);
    const comparison =
      options.reference === undefined
        ? compareArms(arm)
        : (() => {
            const read = readReference(options.reference);
            return read.error === undefined
              ? compareArms(arm, read.raw)
              : ({ status: 'invalid', reasons: [`reference: ${read.error}`], claim: 'none' } as const);
          })();
    log(
      comparison.status === 'comparable'
        ? `comparison: comparable; claim: ${comparison.claim}`
        : `comparison: ${comparison.status} (${comparison.reasons.join(', ')}); claim: ${comparison.claim}`,
    );
    return comparison.status === 'invalid' ? 1 : 0;
  }
  if (options.fromArms !== undefined) {
    const raw = options.fromArms.map((path) => JSON.parse(readFileSync(path, 'utf8')) as unknown);
    const multi = aggregateArms(raw as ParityArmReading[]);
    if (multi.fingerprint.dataset !== options.dataset) {
      throw new Error(
        `--dataset ${options.dataset} does not match the arm dataset ${multi.fingerprint.dataset}; pass the matching --dataset`,
      );
    }
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(multi, null, 2)}\n`);
    for (const line of describeMultiRun(multi)) log(line);
    const comparison =
      options.reference === undefined
        ? compareMultiRun(multi)
        : (() => {
            const read = readReference(options.reference);
            return read.error === undefined
              ? compareMultiRun(multi, read.raw)
              : ({ status: 'invalid', reasons: [`reference: ${read.error}`], claim: 'none' } as const);
          })();
    log(
      comparison.status === 'comparable'
        ? `comparison: comparable; claim: ${comparison.claim}`
        : `comparison: ${comparison.status} (${comparison.reasons.join(', ')}); claim: ${comparison.claim}`,
    );
    return comparison.status === 'invalid' ? 1 : 0;
  }
  const report = await (deps.reading ?? runParity)({
    dataset: options.dataset,
    ...(options.reference === undefined ? {} : { referencePath: options.reference }),
  });
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeParity(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
