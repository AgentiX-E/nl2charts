/**
 * Pre-registered multi-turn arm (round 465): bounded dialogue card against the same pipeline stateless.
 *
 * Round 464 fixed the protocol before any call: on SParC and CoSQL dev, arms A (stateless) and B
 * (bounded dialogue card, four turns / 1,200 characters, rendered by `renderDialogueCard`) answer
 * the same turns with the same assembled SQL recipe, `deepseek-chat` at temperature zero, one call
 * per turn and no repair loop. `eval/prearms/multi-turn.json` and
 * `docs/design/multi-turn-preregistration.md` carry the registration; this file implements only it.
 *
 * What each turn does:
 *
 * - the frozen dev files are checked against the SHA-256 and per-dialogue counts the round-464
 *   artifact pins, so a run cannot quietly be about different dialogues;
 * - the prompt is `buildAskMessages` over `resolveShipment({ dialect: 'SQLite' }, 'assembled')`,
 *   with the dialogue card as the only difference between arm B and arm A (an empty card adds no
 *   heading, so A is byte-identical to B with an empty dialogue);
 * - the prediction and the gold query are executed on the corpus's own SQLite database through
 *   `eval/bird/oracle.py` and judged with `judgeOfficial` (set comparison, column order matters);
 * - QEX is per turn, IEX (all judged turns of a dialogue correct) is secondary, and the verdict is
 *   the registered bar: pooled QEX delta B - A >= +5.0pp, exact McNemar p < 0.05, and neither
 *   dataset negative.
 *
 * Staging is enforced before the first call: the slice (63 turns) is capped at CNY 1.00 and the two
 * full-dev stages (1,203 / 1,007 turns) require the operator to declare `--slice-cleared` and fit
 * `spent + 1.5 x projected <= CNY 10.00`. The bill is measured from the provider's own token counts.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { buildAskMessages, createHttpProvider, resolveShipment } from '@agentix-e/nl2charts-ai';
import type { LlmMessage, LlmProvider, LlmUsage, SchemaTable } from '@agentix-e/nl2charts-ai';
import { renderDialogueCard, schemaDigest } from '@agentix-e/nl2charts-core/conversation';
import type { ConversationTurn, TurnOutcome } from '@agentix-e/nl2charts-core/conversation';
import { judgeOfficial, mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { createOracle } from './bird/oracle.js';
import type { Oracle, OracleResult } from './bird/oracle.js';
import { billOf, formatYuan } from './price.js';
import { ROOT } from './run.js';
import { mapPool } from './semantic-bird.js';
import { extractSql } from './semantic-bench.js';
import {
  ARM_CAP_CNY,
  BAR_PP,
  SAFETY_MULTIPLE,
  SLICE_CAP_CNY,
  SLICE_TURNS_PER_DATASET,
  ceilingReport,
  classifyTurns,
  readFrozen,
  selectSlice,
} from './multi-turn-ceiling.js';
import type { DatasetName, FrozenArtifact } from './multi-turn-ceiling.js';
import { runIfEntry } from './graph/entry.js';

export const STAGES = ['slice', 'sparc-full', 'cosql-full'] as const;
export type StageName = (typeof STAGES)[number];

/** The card bounds the registration fixed: four turns, 1,200 characters. */
export const CARD_OPTIONS = { maxTurns: 4, maxChars: 1200 } as const;

export const DEFAULT_BASELINE = 'eval/baseline/multi-turn-dev.json';
export const DEFAULT_OUT = 'eval/out/multi-turn-arm.json';

/** The registered verdict threshold: pooled delta must reach this many percentage points. */
export const BAR_DELTA_PP = BAR_PP;
/** Significance threshold of the two-sided exact McNemar test. */
export const BAR_ALPHA = 0.05;

export interface DevTurn {
  readonly utterance: string;
  readonly gold: string;
}

export interface DevDialogue {
  readonly db: string;
  readonly turns: readonly DevTurn[];
}

export interface TurnRef {
  readonly dataset: DatasetName;
  readonly dialogue: number;
  readonly turn: number;
  readonly db: string;
  readonly utterance: string;
  readonly gold: string;
  readonly contextDependent: boolean;
}

export interface ExecuteResult {
  readonly ok: boolean;
  readonly columns?: readonly string[];
  readonly rows?: readonly (readonly unknown[])[];
  readonly error?: string;
}

export interface StageGate {
  readonly stage: StageName;
  readonly turns: number;
  readonly projectedCny: number;
  readonly safetyProjectedCny: number;
  readonly capCny: number;
  readonly spentCny: number;
  readonly allowed: boolean;
  readonly reason?: string;
}

export type CaseReason = 'match' | 'values' | 'column-count' | 'sql-error' | 'no-sql' | 'unjudged';

export interface ArmCase {
  readonly sql: string | undefined;
  readonly ok: boolean;
  readonly reason: CaseReason;
  readonly error?: string;
}

export interface ArmTurnRecord {
  readonly dataset: DatasetName;
  readonly dialogue: number;
  readonly turn: number;
  readonly db: string;
  readonly utterance: string;
  readonly gold: string;
  readonly contextDependent: boolean;
  readonly judged: boolean;
  readonly a: ArmCase;
  readonly b: ArmCase & { readonly card: string };
}

export interface TokenCounts {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
}

export interface DatasetSummary {
  readonly dataset: DatasetName | 'pooled';
  readonly turns: number;
  readonly judged: number;
  readonly unjudged: number;
  readonly aCorrect: number;
  readonly bCorrect: number;
  readonly aQexPct: number;
  readonly bQexPct: number;
  readonly deltaPp: number;
  readonly onlyA: number;
  readonly onlyB: number;
  readonly bothCorrect: number;
  readonly bothWrong: number;
  readonly p: number;
  readonly dialogues: number;
  readonly aIex: number;
  readonly bIex: number;
}

export interface ArmReport {
  readonly generatedAt: string;
  readonly stage: StageName;
  readonly model: string;
  readonly provider: string;
  readonly protocol: {
    readonly arms: string;
    readonly card: { readonly maxTurns: number; readonly maxChars: number };
    readonly barDeltaPp: number;
    readonly barAlpha: number;
    readonly temperature: number;
  };
  readonly gate: StageGate;
  readonly datasets: Readonly<Record<DatasetName, DatasetSummary>>;
  readonly pooled: DatasetSummary;
  readonly verdict: 'supported' | 'not-supported';
  readonly reasons: readonly string[];
  readonly tokens: { readonly A: TokenCounts; readonly B: TokenCounts };
  readonly cost: {
    readonly aCny: number | null;
    readonly bCny: number | null;
    readonly totalCny: number | null;
    readonly spentCny: number;
    readonly cumulativeCny: number | null;
  };
  readonly cases: readonly ArmTurnRecord[];
}

export interface ArmRunOptions {
  readonly stage: StageName;
  readonly model: string;
  readonly provider: LlmProvider;
  readonly turns: readonly TurnRef[];
  readonly schemas: ReadonlyMap<string, readonly SchemaTable[]>;
  readonly execute: (db: string, sql: string) => Promise<ExecuteResult>;
  readonly gate: StageGate;
  readonly concurrency?: number;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

export function digestBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Refuse a raw dev file whose digest is not the one the frozen artifact pinned. */
export function verifyDevFile(name: DatasetName, bytes: Buffer | string, artifact: FrozenArtifact): void {
  const digest = digestBytes(bytes);
  if (digest !== artifact.datasets[name].sha256) {
    throw new Error(`${name} dev file has sha256 ${digest}, the frozen artifact pins ${artifact.datasets[name].sha256}`);
  }
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}

/** Parse SParC/CoSQL dev JSON into dialogues of `{ utterance, gold }` turns. */
export function dialogueTurns(name: DatasetName, raw: unknown): readonly DevDialogue[] {
  if (!Array.isArray(raw)) throw new Error(`${name} dev must be a JSON array of dialogues`);
  return raw.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`${name} dialogue ${String(index)} must be an object`);
    const record = entry as Record<string, unknown>;
    if (name === 'sparc') {
      const db = requireString(record['db_id'], `${name} dialogue ${String(index)} db_id`);
      const utterances = record['interaction_utterance'];
      const queries = record['interaction_query'];
      if (!Array.isArray(utterances) || !Array.isArray(queries)) {
        throw new Error(`${name} dialogue ${String(index)} needs interaction_utterance and interaction_query arrays`);
      }
      if (utterances.length !== queries.length || utterances.length === 0) {
        throw new Error(`${name} dialogue ${String(index)} has ${String(utterances.length)} utterances and ${String(queries.length)} queries`);
      }
      const turns = utterances.map((utterance, turn) => ({
        utterance: requireString(utterance, `${name} dialogue ${String(index)} turn ${String(turn)} utterance`),
        gold: requireString(queries[turn], `${name} dialogue ${String(index)} turn ${String(turn)} query`),
      }));
      return { db, turns };
    }
    const db = requireString(record['database_id'], `${name} dialogue ${String(index)} database_id`);
    const interaction = record['interaction'];
    if (!Array.isArray(interaction) || interaction.length === 0) {
      throw new Error(`${name} dialogue ${String(index)} needs a non-empty interaction array`);
    }
    const turns = interaction.map((item, turn) => {
      if (typeof item !== 'object' || item === null) {
        throw new Error(`${name} dialogue ${String(index)} turn ${String(turn)} must be an object`);
      }
      const entryRecord = item as Record<string, unknown>;
      return {
        utterance: requireString(entryRecord['utterance'], `${name} dialogue ${String(index)} turn ${String(turn)} utterance`),
        gold: requireString(entryRecord['query'], `${name} dialogue ${String(index)} turn ${String(turn)} query`),
      };
    });
    return { db, turns };
  });
}

/** Refuse parsed dialogues whose per-dialogue turn and context-dependent counts disagree with the artifact. */
export function verifyDialogueCounts(
  name: DatasetName,
  dialogues: readonly DevDialogue[],
  artifact: FrozenArtifact,
): void {
  const frozen = artifact.datasets[name];
  if (dialogues.length !== frozen.dialogues) {
    throw new Error(`${name}: ${String(dialogues.length)} dialogues parsed, the frozen artifact pins ${String(frozen.dialogues)}`);
  }
  for (let index = 0; index < dialogues.length; index += 1) {
    const turns = (dialogues[index] as DevDialogue).turns;
    if (turns.length !== frozen.dialogueTurns[index]) {
      throw new Error(
        `${name} dialogue ${String(index)} has ${String(turns.length)} turns, the frozen artifact pins ${String(frozen.dialogueTurns[index])}`,
      );
    }
    const dependent = classifyTurns(turns.map((turn) => turn.utterance)).filter((flag) => flag).length;
    if (dependent !== frozen.dialogueDependent[index]) {
      throw new Error(
        `${name} dialogue ${String(index)} has ${String(dependent)} context-dependent turns, the frozen artifact pins ${String(frozen.dialogueDependent[index])}`,
      );
    }
  }
}

function turnRefs(name: DatasetName, dialogueIndex: number, dialogue: DevDialogue): readonly TurnRef[] {
  const flags = classifyTurns(dialogue.turns.map((turn) => turn.utterance));
  return dialogue.turns.map((turn, turnIndex) => ({
    dataset: name,
    dialogue: dialogueIndex,
    turn: turnIndex,
    db: dialogue.db,
    utterance: turn.utterance,
    gold: turn.gold,
    contextDependent: flags[turnIndex] === true,
  }));
}

/** Every turn of every dialogue of one dev file, in file order. */
export function allTurns(name: DatasetName, dialogues: readonly DevDialogue[]): readonly TurnRef[] {
  return dialogues.flatMap((dialogue, index) => turnRefs(name, index, dialogue));
}

/** The seeded slice: whole dialogues in `sha256("465:<dataset>:<index>")` order until 30 turns. */
export function sliceTurns(name: DatasetName, dialogues: readonly DevDialogue[], artifact: FrozenArtifact): readonly TurnRef[] {
  const slice = selectSlice(name, artifact.datasets[name], SLICE_TURNS_PER_DATASET);
  const out: TurnRef[] = [];
  for (const dialogueIndex of slice.dialogueIndices) {
    const dialogue = dialogues[dialogueIndex];
    if (dialogue === undefined) {
      throw new Error(`${name} dialogue ${String(dialogueIndex)} named by the slice is missing from the dev file`);
    }
    out.push(...turnRefs(name, dialogueIndex, dialogue));
  }
  if (out.length !== slice.turns) {
    throw new Error(`${name} slice holds ${String(out.length)} turns, the frozen artifact says ${String(slice.turns)}`);
  }
  return out;
}

/** The turns a stage scores: the seeded slice, or every turn of one dataset. */
export function turnsForStage(
  stage: StageName,
  sparc: readonly DevDialogue[],
  cosql: readonly DevDialogue[],
  artifact: FrozenArtifact,
): readonly TurnRef[] {
  if (stage === 'slice') {
    return [...sliceTurns('sparc', sparc, artifact), ...sliceTurns('cosql', cosql, artifact)];
  }
  const name: DatasetName = stage === 'sparc-full' ? 'sparc' : 'cosql';
  const turns = allTurns(name, name === 'sparc' ? sparc : cosql);
  if (turns.length !== artifact.datasets[name].turns) {
    throw new Error(`${name} holds ${String(turns.length)} turns, the frozen artifact pins ${String(artifact.datasets[name].turns)}`);
  }
  return turns;
}

/**
 * The two messages one turn sends. Both arms go through the same assembled SQL recipe; the
 * dialogue card is the only input that differs, and an empty card leaves the prompt byte-identical.
 */
export function buildTurnMessages(
  question: string,
  schema: readonly SchemaTable[],
  dialogue?: string,
): readonly [LlmMessage, LlmMessage] {
  const resolved = resolveShipment({ dialect: 'SQLite' }, 'assembled');
  const built = buildAskMessages({
    question,
    schema,
    prompt: resolved.options,
    linking: resolved.linking,
    ...(dialogue === undefined || dialogue.trim().length === 0 ? {} : { dialogue }),
  });
  return built.messages;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Read one database's tables and columns from SQLite, in the shape `renderSchemaCard` draws. */
export async function schemaForDatabase(oracle: Pick<Oracle, 'run'>, db: string): Promise<readonly SchemaTable[]> {
  const listing = await oracle.run(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  if (!listing.ok) throw new Error(`schema listing failed for ${db}: ${listing.error ?? 'unknown error'}`);
  const tables: SchemaTable[] = [];
  for (const row of listing.rows) {
    const name = row[0];
    if (typeof name !== 'string') throw new Error(`schema listing for ${db} returned a non-string table name`);
    const info = await oracle.run(db, `PRAGMA table_info(${quoteIdentifier(name)})`);
    if (!info.ok) throw new Error(`table info failed for ${db}.${name}: ${info.error ?? 'unknown error'}`);
    const columns = info.rows.map((column) => {
      const columnName = column[1];
      if (typeof columnName !== 'string') throw new Error(`table info for ${db}.${name} returned a non-string column name`);
      const declared = typeof column[2] === 'string' ? column[2].trim() : '';
      return { name: columnName, type: declared === '' ? 'ANY' : declared };
    });
    tables.push({ table: name, columns });
  }
  return tables;
}

/** The cost gate one stage must pass before any model call is made. */
export function stageGate(artifact: FrozenArtifact, stage: StageName, spentCny = 0): StageGate {
  const report = ceilingReport(artifact, BAR_PP);
  const cost = report.cost;
  const turns =
    stage === 'slice' ? report.slice.turns : artifact.datasets[stage === 'sparc-full' ? 'sparc' : 'cosql'].turns;
  const projectedCny =
    stage === 'slice' ? cost.sliceProjectedCny : cost[stage === 'sparc-full' ? 'sparcProjectedCny' : 'cosqlProjectedCny'];
  const capCny = stage === 'slice' ? SLICE_CAP_CNY : ARM_CAP_CNY;
  const safetyProjectedCny = roundFour(projectedCny * SAFETY_MULTIPLE);
  const allowed = Number.isFinite(spentCny) && spentCny >= 0 && spentCny + safetyProjectedCny <= capCny;
  return {
    stage,
    turns,
    projectedCny,
    safetyProjectedCny,
    capCny,
    spentCny,
    allowed,
    ...(allowed
      ? {}
      : { reason: `spent ${String(spentCny)} + safety projection ${formatYuan(safetyProjectedCny)} exceeds the ${formatYuan(capCny)} cap` }),
  };
}

/** What the bounded card shows for one arm-B turn: the statement and the observed result shape. */
function outcomeFor(sql: string, execution: ExecuteResult | undefined): TurnOutcome {
  if (sql === '') return { status: 'refused', code: 'NO_SQL' };
  if (execution === undefined || !execution.ok) return { status: 'refused', code: 'SQL_ERROR' };
  return { status: 'ok', columns: execution.columns ?? [], rows: (execution.rows ?? []).length };
}

function caseOf(
  judged: boolean,
  goldRows: readonly (readonly unknown[])[],
  sql: string | undefined,
  execution: ExecuteResult | undefined,
): ArmCase {
  if (!judged) return { sql, ok: false, reason: 'unjudged' };
  if (sql === undefined || sql === '') return { sql: undefined, ok: false, reason: 'no-sql' };
  if (execution === undefined || !execution.ok) {
    return { sql, ok: false, reason: 'sql-error', ...(execution?.error === undefined ? {} : { error: execution.error }) };
  }
  const verdict = judgeOfficial(goldRows, execution.rows ?? []);
  return { sql, ok: verdict === 'match', reason: verdict };
}

function zeroTokens(): { promptTokens: number; completionTokens: number; cachedPromptTokens: number } {
  return { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 };
}

function accumulate(target: { promptTokens: number; completionTokens: number; cachedPromptTokens: number }, usage: LlmUsage | undefined): void {
  if (usage === undefined) return;
  target.promptTokens += usage.promptTokens;
  target.completionTokens += usage.completionTokens;
  target.cachedPromptTokens += usage.cachedPromptTokens ?? 0;
}

interface DialogueRun {
  readonly dataset: DatasetName;
  readonly dialogue: number;
  readonly turns: readonly TurnRef[];
}

function groupByDialogue(turns: readonly TurnRef[]): readonly DialogueRun[] {
  const groups = new Map<string, DialogueRun>();
  for (const turn of turns) {
    const key = `${turn.dataset}:${String(turn.dialogue)}`;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { dataset: turn.dataset, dialogue: turn.dialogue, turns: [turn] });
    } else {
      (existing.turns as TurnRef[]).push(turn);
    }
  }
  return [...groups.values()].map((group) => ({
    dataset: group.dataset,
    dialogue: group.dialogue,
    turns: group.turns.slice().sort((left, right) => left.turn - right.turn),
  }));
}

/** Run both arms over the given turns and build the pre-registered report. */
export async function runArm(options: ArmRunOptions): Promise<ArmReport> {
  const tokensA = zeroTokens();
  const tokensB = zeroTokens();
  const metered = (target: { promptTokens: number; completionTokens: number; cachedPromptTokens: number }): LlmProvider => ({
    id: options.provider.id,
    model: options.provider.model,
    complete: async (request, callOptions) => {
      const response = await options.provider.complete(request, callOptions);
      accumulate(target, response.usage);
      return response;
    },
  });
  const providerA = metered(tokensA);
  const providerB = metered(tokensB);

  const dialogues = groupByDialogue(options.turns);
  const log = options.log;
  const completed = await mapPool(dialogues, options.concurrency ?? 4, async (dialogueRun) => {
    const history: ConversationTurn[] = [];
    const records: ArmTurnRecord[] = [];
    for (const turn of dialogueRun.turns) {
      const schema = options.schemas.get(turn.db);
      if (schema === undefined) throw new Error(`no schema loaded for database ${turn.db}`);
      const goldResult = await options.execute(turn.db, turn.gold);
      const judged = goldResult.ok;
      const goldRows = goldResult.rows ?? [];

      const replyA = await providerA.complete({
        messages: buildTurnMessages(turn.utterance, schema),
        temperature: 0,
        purpose: 'generate',
      });
      const sqlA = extractSql(replyA.text);
      const executionA = sqlA === '' ? undefined : await options.execute(turn.db, sqlA);

      const card = renderDialogueCard({ turns: history }, CARD_OPTIONS);
      const replyB = await providerB.complete({
        messages: buildTurnMessages(turn.utterance, schema, card),
        temperature: 0,
        purpose: 'generate',
      });
      const sqlB = extractSql(replyB.text);
      const executionB = sqlB === '' ? undefined : await options.execute(turn.db, sqlB);

      const aCase = caseOf(judged, goldRows, sqlA === '' ? undefined : sqlA, executionA);
      const bCase = caseOf(judged, goldRows, sqlB === '' ? undefined : sqlB, executionB);
      history.push({
        index: history.length,
        question: turn.utterance,
        standalone: turn.utterance,
        request: { language: 'sql', sql: sqlB },
        outcome: outcomeFor(sqlB, executionB),
        schemaDigest: schemaDigest(schema),
      });
      records.push({
        dataset: turn.dataset,
        dialogue: turn.dialogue,
        turn: turn.turn,
        db: turn.db,
        utterance: turn.utterance,
        gold: turn.gold,
        contextDependent: turn.contextDependent,
        judged,
        a: aCase,
        b: { ...bCase, card },
      });
    }
    if (log !== undefined) {
      log(`multi-turn arm: dialogue ${dialogueRun.dataset}:${String(dialogueRun.dialogue)} (${String(records.length)} turn(s)) done`);
    }
    return records;
  });
  const cases = completed.flat().sort((left, right) => {
    if (left.dataset !== right.dataset) return left.dataset < right.dataset ? -1 : 1;
    return left.dialogue - right.dialogue || left.turn - right.turn;
  });

  const sparc = summarize('sparc', cases);
  const cosql = summarize('cosql', cases);
  const pooled = summarize('pooled', cases);
  const decision = decideVerdict(pooled, [sparc, cosql]);

  const aCny = billOf(options.model, tokensA);
  const bCny = billOf(options.model, tokensB);
  const totalCny = aCny === undefined || bCny === undefined ? null : roundFour(aCny + bCny);
  return {
    generatedAt: (options.now ?? (() => new Date().toISOString()))(),
    stage: options.stage,
    model: options.model,
    provider: options.provider.id,
    protocol: {
      arms: 'A stateless vs B bounded dialogue card, same assembled SQL recipe, one call per turn, temperature 0',
      card: { maxTurns: CARD_OPTIONS.maxTurns, maxChars: CARD_OPTIONS.maxChars },
      barDeltaPp: BAR_DELTA_PP,
      barAlpha: BAR_ALPHA,
      temperature: 0,
    },
    gate: options.gate,
    datasets: { sparc, cosql },
    pooled,
    verdict: decision.verdict,
    reasons: decision.reasons,
    tokens: { A: tokensA, B: tokensB },
    cost: {
      aCny: aCny === undefined ? null : roundFour(aCny),
      bCny: bCny === undefined ? null : roundFour(bCny),
      totalCny,
      spentCny: options.gate.spentCny,
      cumulativeCny: totalCny === null ? null : roundFour(options.gate.spentCny + totalCny),
    },
    cases,
  };
}

/** QEX and IEX of one population (a dataset, or pooled over both). */
export function summarize(dataset: DatasetName | 'pooled', records: readonly ArmTurnRecord[]): DatasetSummary {
  const population = dataset === 'pooled' ? records : records.filter((record) => record.dataset === dataset);
  let judged = 0;
  let aCorrect = 0;
  let bCorrect = 0;
  let onlyA = 0;
  let onlyB = 0;
  let bothCorrect = 0;
  let bothWrong = 0;
  const byDialogue = new Map<string, { anyJudged: boolean; a: boolean; b: boolean }>();
  for (const record of population) {
    if (record.judged) {
      judged += 1;
      if (record.a.ok) aCorrect += 1;
      if (record.b.ok) bCorrect += 1;
      if (record.a.ok && record.b.ok) bothCorrect += 1;
      else if (record.a.ok) onlyA += 1;
      else if (record.b.ok) onlyB += 1;
      else bothWrong += 1;
    }
    const key = `${record.dataset}:${String(record.dialogue)}`;
    let entry = byDialogue.get(key);
    if (entry === undefined) {
      entry = { anyJudged: false, a: true, b: true };
      byDialogue.set(key, entry);
    }
    if (record.judged) {
      entry.anyJudged = true;
      if (!record.a.ok) entry.a = false;
      if (!record.b.ok) entry.b = false;
    }
  }
  let dialogues = 0;
  let aIex = 0;
  let bIex = 0;
  for (const entry of byDialogue.values()) {
    if (!entry.anyJudged) continue;
    dialogues += 1;
    if (entry.a) aIex += 1;
    if (entry.b) bIex += 1;
  }
  return {
    dataset,
    turns: population.length,
    judged,
    unjudged: population.length - judged,
    aCorrect,
    bCorrect,
    aQexPct: judged === 0 ? 0 : roundTwo((aCorrect / judged) * 100),
    bQexPct: judged === 0 ? 0 : roundTwo((bCorrect / judged) * 100),
    deltaPp: judged === 0 ? 0 : roundTwo(((bCorrect - aCorrect) / judged) * 100),
    onlyA,
    onlyB,
    bothCorrect,
    bothWrong,
    p: mcnemarExact(onlyB, onlyA),
    dialogues,
    aIex,
    bIex,
  };
}

/** The registered bar: pooled delta >= +5.0pp, p < 0.05, neither dataset negative. */
export function decideVerdict(
  pooled: DatasetSummary,
  datasets: readonly DatasetSummary[],
): { readonly verdict: 'supported' | 'not-supported'; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (!(pooled.deltaPp >= BAR_DELTA_PP)) {
    reasons.push(`pooled delta ${String(pooled.deltaPp)}pp is below +${String(BAR_DELTA_PP)}pp`);
  }
  if (!(pooled.p < BAR_ALPHA)) reasons.push(`pooled exact McNemar p=${String(pooled.p)} is not below ${String(BAR_ALPHA)}`);
  for (const dataset of datasets) {
    if (dataset.judged > 0 && dataset.deltaPp < 0) {
      reasons.push(`${dataset.dataset} delta ${String(dataset.deltaPp)}pp is negative`);
    }
  }
  return { verdict: reasons.length === 0 ? 'supported' : 'not-supported', reasons };
}

export interface ArmArgs {
  readonly stage: StageName;
  readonly spentCny: number;
  readonly sliceCleared: boolean;
  readonly baseline: string;
  readonly out: string;
  readonly cache?: string;
  readonly concurrency: number;
}

export function parseArgs(argv: readonly string[]): ArmArgs {
  let stage: string | undefined;
  let spentCny = 0;
  let sliceCleared = false;
  let baseline = DEFAULT_BASELINE;
  let out = DEFAULT_OUT;
  let cache: string | undefined;
  let concurrency = 4;
  const valueAfter = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--stage':
        stage = valueAfter(flag, index);
        index += 1;
        break;
      case '--spent': {
        const raw = valueAfter(flag, index);
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) throw new Error(`--spent must be a non-negative number of yuan, got ${raw}`);
        spentCny = value;
        index += 1;
        break;
      }
      case '--slice-cleared':
        sliceCleared = true;
        break;
      case '--baseline':
        baseline = valueAfter(flag, index);
        index += 1;
        break;
      case '--out':
        out = valueAfter(flag, index);
        index += 1;
        break;
      case '--cache':
        cache = valueAfter(flag, index);
        index += 1;
        break;
      case '--concurrency': {
        const raw = valueAfter(flag, index);
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) throw new Error(`--concurrency must be a positive integer, got ${raw}`);
        concurrency = value;
        index += 1;
        break;
      }
      default:
        throw new Error(`unrecognized argument: ${flag}`);
    }
  }
  if (stage === undefined) throw new Error(`--stage is required: one of ${STAGES.join(', ')}`);
  if (!(STAGES as readonly string[]).includes(stage)) throw new Error(`--stage must be one of ${STAGES.join(', ')}, got ${stage}`);
  return {
    stage: stage as StageName,
    spentCny,
    sliceCleared,
    baseline,
    out,
    ...(cache === undefined ? {} : { cache }),
    concurrency,
  };
}

/** The provider this file talks to, or a refusal naming the missing environment variable. */
export function providerFromEnv(env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): LlmProvider {
  const apiKey = env.LLM_API_KEY ?? env.DEEPSEEK_API_KEY ?? '';
  if (apiKey === '') {
    throw new Error('multi-turn arm: no key. Set LLM_API_KEY (preferred) or DEEPSEEK_API_KEY in the environment, never in the repository');
  }
  return createHttpProvider({
    baseUrl: env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey,
    model: env.LLM_MODEL ?? 'deepseek-chat',
    retries: 3,
    timeoutMs: 120_000,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
}

function resolvePath(path: string): string {
  return isAbsolute(path) ? path : resolve(ROOT, path);
}

function readDevFile(path: string): Buffer {
  if (!existsSync(path)) throw new Error(`missing ${path}; run pnpm bench:multi-turn:fetch first`);
  return readFileSync(path);
}

export interface ArmDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly provider?: LlmProvider;
  readonly fetch?: typeof fetch;
  readonly cacheDir?: string;
  readonly baseline?: string;
  readonly out?: string;
  readonly oracleScript?: string;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

export async function main(argv: readonly string[], deps: ArmDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const env = deps.env ?? process.env;
  const args = parseArgs(argv);
  if (args.stage !== 'slice' && !args.sliceCleared) {
    log(`REFUSED: stage ${args.stage} requires --slice-cleared, which is recorded only after the slice cleared the +${String(BAR_DELTA_PP)}pp bar`);
    return 4;
  }
  const artifact = readFrozen(resolvePath(deps.baseline ?? args.baseline));
  const gate = stageGate(artifact, args.stage, args.spentCny);
  if (!gate.allowed) {
    log(`REFUSED: ${gate.stage} stage ${gate.reason as string}`);
    return 4;
  }
  const cacheDir = resolvePath(deps.cacheDir ?? args.cache ?? env.MULTI_TURN_CACHE ?? join(ROOT, 'eval/.cache/multi-turn'));
  const sparcBytes = readDevFile(join(cacheDir, 'sparc-dev.json'));
  const cosqlBytes = readDevFile(join(cacheDir, 'cosql-dev.json'));
  verifyDevFile('sparc', sparcBytes, artifact);
  verifyDevFile('cosql', cosqlBytes, artifact);
  const sparc = dialogueTurns('sparc', JSON.parse(sparcBytes.toString('utf8')) as unknown);
  const cosql = dialogueTurns('cosql', JSON.parse(cosqlBytes.toString('utf8')) as unknown);
  verifyDialogueCounts('sparc', sparc, artifact);
  verifyDialogueCounts('cosql', cosql, artifact);
  const turns = turnsForStage(args.stage, sparc, cosql, artifact);
  const databasesRoot = join(cacheDir, 'spider', 'database');
  if (!existsSync(databasesRoot)) throw new Error(`missing ${databasesRoot}; run pnpm bench:multi-turn:fetch first`);
  const oracle = createOracle(deps.oracleScript ?? join(ROOT, 'eval/bird/oracle.py'), databasesRoot);
  try {
    const schemas = new Map<string, readonly SchemaTable[]>();
    for (const db of [...new Set(turns.map((turn) => turn.db))].sort()) {
      schemas.set(db, await schemaForDatabase(oracle, db));
    }
    const provider = deps.provider ?? providerFromEnv(env, deps.fetch);
    log(
      `multi-turn arm: stage ${args.stage}, ${String(turns.length)} turn(s), ${String(schemas.size)} database(s), ${provider.model}; ` +
        `projection ${formatYuan(gate.projectedCny)} (safety ${formatYuan(gate.safetyProjectedCny)}, cap ${formatYuan(gate.capCny)}, spent ${formatYuan(gate.spentCny)})`,
    );
    const report = await runArm({
      stage: args.stage,
      model: provider.model,
      provider,
      turns,
      schemas,
      execute: async (db, sql): Promise<ExecuteResult> => {
        const result: OracleResult = await oracle.run(db, sql);
        return result.ok
          ? { ok: true, columns: result.columns, rows: result.rows }
          : { ok: false, error: result.error ?? 'execution failed' };
      },
      gate,
      concurrency: args.concurrency,
      log,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    const out = resolvePath(deps.out ?? args.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    log(
      `multi-turn arm: A ${String(report.pooled.aQexPct)}% (${String(report.pooled.aCorrect)}/${String(report.pooled.judged)}), ` +
        `B ${String(report.pooled.bQexPct)}% (${String(report.pooled.bCorrect)}/${String(report.pooled.judged)}), ` +
        `delta ${String(report.pooled.deltaPp)}pp, p=${String(report.pooled.p)}, verdict ${report.verdict}`,
    );
    if (report.reasons.length > 0) {
      for (const reason of report.reasons) log(`  not supported: ${reason}`);
    }
    log(`  bill ${report.cost.totalCny === null ? 'unpriced' : formatYuan(report.cost.totalCny)}`);
    log(`  wrote ${out}`);
    return 0;
  } finally {
    await oracle.close();
  }
}

export async function runCli(deps: ArmDeps = {}): Promise<number> {
  try {
    return await main(process.argv.slice(2), deps);
  } catch (error) {
    console.error(`multi-turn arm: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => runCli());
