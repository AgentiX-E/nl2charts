/**
 * Zero-call ceiling for the multi-turn conversation arm (round 464).
 *
 * The paid question is narrow: on SParC and CoSQL dev, does a bounded dialogue card (arm B)
 * beat the same pipeline without one (arm A)? Before dispatching anything, the frozen data
 * says how many turns a card could possibly change: a card can only move a turn whose
 * utterance does not determine the gold query by itself. This script measures that share
 * with a closed anaphora/ellipsis classifier and prints the ceiling against the +5pp bar.
 *
 * It reads a committed derived artifact (`eval/baseline/multi-turn-dev.json`) holding, per
 * dialogue, its turn count and its context-dependent turn count, plus the SHA-256 of the
 * raw dev file it was derived from. Passing the raw files recomputes the artifact and
 * refuses a mismatch. No model is called and no database is opened.
 */
import { defaultLlmModel } from './providers.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { billOf } from './price.js';
import { ROOT } from './run.js';
import { isEntry, runIfEntry } from './graph/entry.js';

export const BAR_PP = 5;
export const SLICE_TURNS_PER_DATASET = 30;
/** The card cap in `renderDialogueCard` is 1,200 characters; four characters per token is the house estimate. */
export const CARD_TOKENS_PER_TURN = 320;
export const SLICE_CAP_CNY = 1;
export const ARM_CAP_CNY = 10;
export const SAFETY_MULTIPLE = 1.5;
export const BASELINE_PATH = 'eval/baseline/multi-turn-dev.json';
export const DEFAULT_OUT = 'eval/out/multi-turn-ceiling.json';

export const DATASET_NAMES = ['sparc', 'cosql'] as const;
export type DatasetName = (typeof DATASET_NAMES)[number];

const SOURCES: Readonly<Record<DatasetName, string>> = {
  sparc: 'SParC dev (Yale-LILY; HuggingFace aherntech/sparc dev.json, 422 dialogues)',
  cosql: 'CoSQL dev (Yale-LILY; HuggingFace avandar2024/cosql sql_state_tracking/cosql_dev.json)',
};

const ANAPHORIC =
  /\b(it|its|they|them|their|theirs|this|that|these|those|he|she|him|her|his|hers|one|ones|same|such|former|latter|above|previous|both)\b/i;
const LEADING =
  /^\s*(and|or|but|also|then|now|instead|same|only|just|not|what about|how about|what else|anything else|other)\b/i;
const PHRASE =
  /\b(of these|of those|of them|of which|among them|among these|among those|in that|in those|from that|from those|for those|for these|with it|with them|without it)\b/i;

/** Closed marker test: the utterance needs an earlier turn to be read as a full question. */
export function isContextDependent(utterance: string): boolean {
  return ANAPHORIC.test(utterance) || LEADING.test(utterance) || PHRASE.test(utterance);
}

/** Flags per turn: the first turn is always standalone, later turns by the closed marker test. */
export function classifyTurns(utterances: readonly string[]): readonly boolean[] {
  return utterances.map((utterance, index) => index > 0 && isContextDependent(utterance));
}

function parseUtterances(name: DatasetName, raw: unknown): readonly (readonly string[])[] {
  if (!Array.isArray(raw)) throw new Error(`${name} dev must be a JSON array of dialogues`);
  return raw.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`${name} dialogue ${index} must be an object`);
    const record = entry as Record<string, unknown>;
    const utterances =
      name === 'sparc'
        ? record['interaction_utterance']
        : Array.isArray(record['interaction'])
          ? (record['interaction'] as unknown[]).map((turn) =>
              typeof turn === 'object' && turn !== null ? (turn as Record<string, unknown>)['utterance'] : undefined,
            )
          : undefined;
    if (!Array.isArray(utterances) || !utterances.every((value) => typeof value === 'string')) {
      throw new Error(`${name} dialogue ${index} needs string utterances`);
    }
    return utterances as string[];
  });
}

export interface DatasetFrozen {
  readonly source: string;
  readonly sha256: string;
  readonly dialogues: number;
  readonly turns: number;
  readonly contextDependent: number;
  readonly dialogueTurns: readonly number[];
  readonly dialogueDependent: readonly number[];
}

export interface FrozenArtifact {
  readonly schemaVersion: 1;
  readonly kind: 'multi-turn-dev-frozen';
  readonly datasets: Readonly<Record<DatasetName, DatasetFrozen>>;
}

function buildDataset(name: DatasetName, raw: unknown, sha256: string): DatasetFrozen {
  const dialogues = parseUtterances(name, raw);
  const dialogueTurns: number[] = [];
  const dialogueDependent: number[] = [];
  for (const utterances of dialogues) {
    dialogueTurns.push(utterances.length);
    dialogueDependent.push(classifyTurns(utterances).filter((flag) => flag).length);
  }
  return {
    source: SOURCES[name],
    sha256,
    dialogues: dialogues.length,
    turns: dialogueTurns.reduce((sum, value) => sum + value, 0),
    contextDependent: dialogueDependent.reduce((sum, value) => sum + value, 0),
    dialogueTurns,
    dialogueDependent,
  };
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Build the frozen artifact from raw SParC and CoSQL dev JSON bytes. */
export function artifactFromFiles(
  sparc: { readonly bytes: Buffer | string; readonly source?: string },
  cosql: { readonly bytes: Buffer | string; readonly source?: string },
): FrozenArtifact {
  const sparcRaw = JSON.parse(String(sparc.bytes)) as unknown;
  const cosqlRaw = JSON.parse(String(cosql.bytes)) as unknown;
  const sparcSet = buildDataset('sparc', sparcRaw, sha256(sparc.bytes));
  const cosqlSet = buildDataset('cosql', cosqlRaw, sha256(cosql.bytes));
  return {
    schemaVersion: 1,
    kind: 'multi-turn-dev-frozen',
    datasets: {
      sparc: sparc.source === undefined ? sparcSet : { ...sparcSet, source: sparc.source },
      cosql: cosql.source === undefined ? cosqlSet : { ...cosqlSet, source: cosql.source },
    },
  };
}

function integer(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function integerArray(value: unknown, label: string): readonly number[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((entry, index) => integer(entry, `${label}[${index}]`));
}

function validateDataset(name: DatasetName, value: unknown): DatasetFrozen {
  if (typeof value !== 'object' || value === null) throw new Error(`datasets.${name} must be an object`);
  const record = value as Record<string, unknown>;
  if (typeof record['source'] !== 'string') throw new Error(`datasets.${name}.source must be a string`);
  if (typeof record['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(record['sha256'])) {
    throw new Error(`datasets.${name}.sha256 must be a 64-character hex digest`);
  }
  const dialogueTurns = integerArray(record['dialogueTurns'], `datasets.${name}.dialogueTurns`);
  const dialogueDependent = integerArray(record['dialogueDependent'], `datasets.${name}.dialogueDependent`);
  if (dialogueTurns.length !== dialogueDependent.length) {
    throw new Error(`datasets.${name}: turn and dependent arrays differ in length`);
  }
  if (dialogueTurns.some((turns, index) => (dialogueDependent[index] as number) > turns)) {
    throw new Error(`datasets.${name}: a dialogue has more dependent turns than turns`);
  }
  const turns = integer(record['turns'], `datasets.${name}.turns`);
  const contextDependent = integer(record['contextDependent'], `datasets.${name}.contextDependent`);
  const expectedTurns = dialogueTurns.reduce((sum, item) => sum + item, 0);
  const expectedDependent = dialogueDependent.reduce((sum, item) => sum + item, 0);
  if (turns !== expectedTurns || contextDependent !== expectedDependent) {
    throw new Error(`datasets.${name}: totals do not match the per-dialogue counts`);
  }
  const dialogues = integer(record['dialogues'], `datasets.${name}.dialogues`);
  if (dialogues !== dialogueTurns.length) throw new Error(`datasets.${name}: dialogues does not match dialogueTurns`);
  return {
    source: record['source'],
    sha256: record['sha256'],
    dialogues,
    turns,
    contextDependent,
    dialogueTurns,
    dialogueDependent,
  };
}

/** Read and validate the committed derived artifact. */
export function validateArtifact(value: unknown): FrozenArtifact {
  if (typeof value !== 'object' || value === null) throw new Error('frozen artifact must be an object');
  const record = value as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) throw new Error('frozen artifact schemaVersion must be 1');
  if (record['kind'] !== 'multi-turn-dev-frozen') throw new Error('frozen artifact kind must be multi-turn-dev-frozen');
  if (typeof record['datasets'] !== 'object' || record['datasets'] === null) throw new Error('frozen artifact needs datasets');
  const datasets = record['datasets'] as Record<string, unknown>;
  return {
    schemaVersion: 1,
    kind: 'multi-turn-dev-frozen',
    datasets: {
      sparc: validateDataset('sparc', datasets['sparc']),
      cosql: validateDataset('cosql', datasets['cosql']),
    },
  };
}

export function readFrozen(path: string): FrozenArtifact {
  return validateArtifact(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

export interface ShareSummary {
  readonly turns: number;
  readonly contextDependent: number;
  readonly sharePct: number;
  readonly clearsBar: boolean;
}

function share(turns: number, contextDependent: number): ShareSummary {
  const sharePct = Math.round((contextDependent / turns) * 10000) / 100;
  return { turns, contextDependent, sharePct, clearsBar: sharePct >= BAR_PP };
}

export interface SliceResult {
  readonly dialogueIndices: readonly number[];
  readonly turns: number;
  readonly contextDependent: number;
  readonly sharePct: number;
}

/**
 * Whole dialogues in a seeded order until the dataset reaches `targetTurns`.
 *
 * The seed is fixed (`465:<dataset>:<index>`) so the slice is identical on every machine and
 * no dialogue is split across a stage boundary.
 */
export function selectSlice(name: DatasetName, dataset: DatasetFrozen, targetTurns: number): SliceResult {
  const order = dataset.dialogueTurns
    .map((_, index) => ({ index, key: sha256(`465:${name}:${index}`) }))
    .sort((left, right) => (left.key === right.key ? left.index - right.index : left.key < right.key ? -1 : 1));
  const dialogueIndices: number[] = [];
  let turns = 0;
  let contextDependent = 0;
  for (const entry of order) {
    dialogueIndices.push(entry.index);
    turns += dataset.dialogueTurns[entry.index] as number;
    contextDependent += dataset.dialogueDependent[entry.index] as number;
    if (turns >= targetTurns) break;
  }
  return {
    dialogueIndices,
    turns,
    contextDependent,
    sharePct: Math.round((contextDependent / turns) * 10000) / 100,
  };
}

export interface CostProjection {
  readonly basisQuestions: number;
  readonly perTurnPerArmCny: number;
  readonly cardTokenOverheadCny: number;
  readonly sliceProjectedCny: number;
  readonly sliceCeilingCny: number;
  readonly sparcProjectedCny: number;
  readonly cosqlProjectedCny: number;
  readonly pooledProjectedCny: number;
  readonly pooledSafetyProjectedCny: number;
  readonly armCapCny: number;
  readonly safetyMultiple: number;
}

const BASIS = {
  questions: 60,
  // `semantic-bird.yml` deepseek-chat schema arm, 60 questions (docs/benchmarks.md, round 451).
  promptTokens: 149_723,
  cachedPromptTokens: 118_656,
  completionTokens: 2_611,
} as const;

function roundYuan(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function costProjection(artifact: FrozenArtifact, sliceTurns: number): CostProjection {
  const perTurnPerArm = billOf(defaultLlmModel(), {
    promptTokens: BASIS.promptTokens / BASIS.questions,
    cachedPromptTokens: BASIS.cachedPromptTokens / BASIS.questions,
    completionTokens: BASIS.completionTokens / BASIS.questions,
  }) as number;
  const cardTokenOverhead = billOf(defaultLlmModel(), {
    promptTokens: CARD_TOKENS_PER_TURN,
    completionTokens: 0,
    cachedPromptTokens: 0,
  }) as number;
  const perTurn = perTurnPerArm * 2 + cardTokenOverhead;
  const sliced = sliceTurns * perTurn;
  const sparcProjected = artifact.datasets.sparc.turns * perTurn;
  const cosqlProjected = artifact.datasets.cosql.turns * perTurn;
  const pooled = sparcProjected + cosqlProjected;
  return {
    basisQuestions: BASIS.questions,
    perTurnPerArmCny: roundYuan(perTurnPerArm),
    cardTokenOverheadCny: roundYuan(cardTokenOverhead),
    sliceProjectedCny: roundYuan(sliced),
    sliceCeilingCny: SLICE_CAP_CNY,
    sparcProjectedCny: roundYuan(sparcProjected),
    cosqlProjectedCny: roundYuan(cosqlProjected),
    pooledProjectedCny: roundYuan(pooled),
    pooledSafetyProjectedCny: roundYuan(pooled * SAFETY_MULTIPLE),
    armCapCny: ARM_CAP_CNY,
    safetyMultiple: SAFETY_MULTIPLE,
  };
}

export interface MultiTurnCeilingReport {
  readonly barPp: number;
  readonly datasets: Readonly<Record<DatasetName, ShareSummary>>;
  readonly pooled: ShareSummary;
  readonly verdict: 'ceiling-clears-bar' | 'closed-in-writing';
  readonly slice: { readonly sparc: SliceResult; readonly cosql: SliceResult } & ShareSummary;
  readonly cost: CostProjection;
}

/** Compute the ceiling, the seeded slice and the cost projection from the frozen artifact. */
export function ceilingReport(artifact: FrozenArtifact, barPp: number = BAR_PP): MultiTurnCeilingReport {
  const sparc = share(artifact.datasets.sparc.turns, artifact.datasets.sparc.contextDependent);
  const cosql = share(artifact.datasets.cosql.turns, artifact.datasets.cosql.contextDependent);
  const pooledTurns = sparc.turns + cosql.turns;
  const pooledDependent = sparc.contextDependent + cosql.contextDependent;
  const pooled = share(pooledTurns, pooledDependent);
  const sparcSlice = selectSlice('sparc', artifact.datasets.sparc, SLICE_TURNS_PER_DATASET);
  const cosqlSlice = selectSlice('cosql', artifact.datasets.cosql, SLICE_TURNS_PER_DATASET);
  const sliceTurns = sparcSlice.turns + cosqlSlice.turns;
  const sliceDependent = sparcSlice.contextDependent + cosqlSlice.contextDependent;
  const withBar: ShareSummary = { ...pooled, clearsBar: pooled.sharePct >= barPp, sharePct: pooled.sharePct };
  const verdict = pooled.sharePct >= barPp ? 'ceiling-clears-bar' : 'closed-in-writing';
  return {
    barPp,
    datasets: {
      sparc: { ...sparc, clearsBar: sparc.sharePct >= barPp },
      cosql: { ...cosql, clearsBar: cosql.sharePct >= barPp },
    },
    pooled: { ...withBar, clearsBar: pooled.sharePct >= barPp },
    verdict,
    slice: {
      sparc: sparcSlice,
      cosql: cosqlSlice,
      turns: sliceTurns,
      contextDependent: sliceDependent,
      sharePct: Math.round((sliceDependent / sliceTurns) * 10000) / 100,
      clearsBar: Math.round((sliceDependent / sliceTurns) * 10000) / 100 >= barPp,
    },
    cost: costProjection(artifact, sliceTurns),
  };
}

export interface CliOptions {
  readonly sparc?: string;
  readonly cosql?: string;
  readonly baseline: string;
  readonly writeFrozen?: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let sparc: string | undefined;
  let cosql: string | undefined;
  let baseline = BASELINE_PATH;
  let writeFrozen: string | undefined;
  let out = DEFAULT_OUT;
  const valueAfter = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--sparc':
        sparc = valueAfter(flag, index);
        index += 1;
        break;
      case '--cosql':
        cosql = valueAfter(flag, index);
        index += 1;
        break;
      case '--baseline':
        baseline = valueAfter(flag, index);
        index += 1;
        break;
      case '--write-frozen':
        writeFrozen = valueAfter(flag, index);
        index += 1;
        break;
      case '--out':
        out = valueAfter(flag, index);
        index += 1;
        break;
      default:
        throw new Error(`unrecognized argument: ${flag}`);
    }
  }
  if ((sparc === undefined) !== (cosql === undefined)) throw new Error('--sparc and --cosql are used together');
  return {
    ...(sparc === undefined ? {} : { sparc }),
    ...(cosql === undefined ? {} : { cosql }),
    baseline,
    ...(writeFrozen === undefined ? {} : { writeFrozen }),
    out,
  };
}

function sameCounts(left: DatasetFrozen, right: DatasetFrozen): boolean {
  return (
    left.sha256 === right.sha256 &&
    JSON.stringify(left.dialogueTurns) === JSON.stringify(right.dialogueTurns) &&
    JSON.stringify(left.dialogueDependent) === JSON.stringify(right.dialogueDependent)
  );
}

/** Compare a recomputed artifact with the committed one and name the first differing field. */
export function assertSameArtifact(committed: FrozenArtifact, computed: FrozenArtifact): void {
  for (const name of DATASET_NAMES) {
    if (!sameCounts(committed.datasets[name], computed.datasets[name])) {
      throw new Error(`frozen ${name} artifact disagrees with the raw dev file`);
    }
  }
}

function resolvePath(path: string): string {
  return isAbsolute(path) ? path : resolve(ROOT, path);
}

function writeJson(path: string, value: unknown): void {
  const target = resolvePath(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}

export function printReport(report: MultiTurnCeilingReport, log: (line: string) => void = console.log): void {
  const { sparc, cosql } = report.datasets;
  log(
    `multi-turn ceiling: sparc ${sparc.contextDependent}/${sparc.turns} (${sparc.sharePct.toFixed(2)}%), ` +
      `cosql ${cosql.contextDependent}/${cosql.turns} (${cosql.sharePct.toFixed(2)}%), ` +
      `pooled ${report.pooled.contextDependent}/${report.pooled.turns} (${report.pooled.sharePct.toFixed(2)}%), ` +
      `bar +${report.barPp}pp`,
  );
  log(
    `slice: ${report.slice.turns} turns, ${report.slice.contextDependent} context-dependent ` +
      `(${report.slice.sharePct.toFixed(2)}%), projected ¥${report.cost.sliceProjectedCny.toFixed(4)}, ` +
      `cap ¥${report.cost.sliceCeilingCny.toFixed(2)}`,
  );
  log(
    `projected full dev: ¥${report.cost.pooledProjectedCny.toFixed(2)} ` +
      `(¥${report.cost.pooledSafetyProjectedCny.toFixed(2)} x${report.cost.safetyMultiple} safety), ` +
      `arm cap ¥${report.cost.armCapCny.toFixed(2)}`,
  );
  log(`verdict: ${report.verdict}`);
}

export function main(argv: readonly string[], log: (line: string) => void = console.log): number {
  const options = parseArgs(argv);
  let artifact: FrozenArtifact;
  if (options.sparc !== undefined && options.cosql !== undefined) {
    const computed = artifactFromFiles(
      { bytes: readFileSync(resolvePath(options.sparc)) },
      { bytes: readFileSync(resolvePath(options.cosql)) },
    );
    if (options.writeFrozen !== undefined) {
      writeJson(options.writeFrozen, computed);
      artifact = computed;
    } else {
      const committed = readFrozen(resolvePath(options.baseline));
      assertSameArtifact(committed, computed);
      artifact = committed;
    }
  } else {
    artifact = readFrozen(resolvePath(options.baseline));
  }
  const report = ceilingReport(artifact);
  writeJson(options.out, report);
  printReport(report, log);
  return 0;
}

if (isEntry(process.argv[1], import.meta.url)) {
  runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
}
