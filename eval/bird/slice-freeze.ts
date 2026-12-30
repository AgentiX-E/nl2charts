/**
 * Freeze the round-452 BIRD 60-question slice into one self-contained re-bucket artifact.
 *
 * Round 467's zero-call question is what the frozen failures are made of, and the two
 * `semantic-bird` artifacts that hold the predictions do not carry the gold statements: a
 * bucket needs both the predicted and the gold SQL. This tool joins the frozen slice selected
 * from BIRD dev with the six arms of the two round-452 runs into one derived artifact, so the
 * re-bucket and the mechanism ceiling that follow need neither the dataset nor the network.
 *
 * Every join is checked rather than assumed: the slice recomputed from dev and `dev_tables`
 * must carry the digest both artifacts recorded (`2f0843cacf0704c7`), the corpus digest must be
 * the frozen `db9e8a1aba23ddd9`, each arm must hold every slice question exactly once, and each
 * arm's passed count must equal the cases it marked passed. A mismatch refuses the artifact
 * instead of producing a census of a different experiment.
 *
 *   pnpm bench:bird:slice-freeze --dev <dev.json> --tables <dev_tables.json> \
 *     --chat <chat-semantic-bird.json> --reasoner <reasoner-semantic-bird.json>
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { ROOT } from '../run.js';
import { questionDigest } from './data.js';
import type { BirdQuestion, BirdTable, Difficulty } from './data.js';
import { SLICE_DATABASES, SLICE_PER_DATABASE, selectSlice, sliceDatabases, sliceDigest } from '../semantic-bird.js';

/** The slice digest and corpus digest the round-451/452 artifacts were taken on. */
export const FROZEN_SLICE_DIGEST = '2f0843cacf0704c7';
export const FROZEN_CORPUS_DIGEST = 'db9e8a1aba23ddd9';

export const DEFAULT_OUT = 'eval/baseline/bird-slice-60.json';

export const RUN_META = {
  chat: { model: 'deepseek-chat', run: 52666358398 },
  reasoner: { model: 'deepseek-reasoner', run: 52666361500 },
} as const;

export const ARM_NAMES = ['schema', 'guide', 'inline'] as const;
export type ArmName = (typeof ARM_NAMES)[number];
export type RunName = 'chat' | 'reasoner';

export interface RebucketQuestion {
  readonly id: number;
  readonly db: string;
  readonly difficulty: string;
  readonly question: string;
  readonly evidence: string;
  readonly gold: string;
}

export interface RebucketCase {
  readonly id: number;
  readonly passed: false;
  readonly sql?: string;
}

export interface RebucketArm {
  readonly passed: number;
  readonly total: number;
  readonly failures: readonly RebucketCase[];
}

export interface RebucketRun {
  readonly model: string;
  readonly run: number;
  readonly artifactSha256: string;
  readonly arms: Readonly<Record<ArmName, RebucketArm>>;
}

export interface RebucketSlice {
  readonly digest: string;
  readonly corpusDigest: string;
  readonly databases: readonly string[];
  readonly questionIds: readonly number[];
  readonly perDatabase: number;
}

export interface RebucketArtifact {
  readonly schemaVersion: 1;
  readonly kind: 'bird-slice-rebucket';
  readonly note: string;
  readonly slice: RebucketSlice;
  readonly questions: readonly RebucketQuestion[];
  readonly runs: Readonly<Record<RunName, RebucketRun>>;
}

const NOTE =
  'The frozen round-452 BIRD 60-question slice with gold statements and the six failed arm statements ' +
  '(chat and reasoner, schema/guide/inline), joined by question id. Derived from BIRD dev (nlile/BIRD-bench ' +
  'dev.json, corpus digest db9e8a1aba23ddd9) and the two round-452 semantic-bird artifacts; no model is called.';

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a number`);
  return value;
}

function requireInteger(value: unknown, label: string): number {
  const parsed = requireNumber(value, label);
  if (!Number.isInteger(parsed)) throw new Error(`${label} must be an integer`);
  return parsed;
}

export function parseQuestions(raw: unknown): readonly BirdQuestion[] {
  if (!Array.isArray(raw)) throw new Error('dev file must be a JSON array of questions');
  return raw.map((entry, index) => {
    const record = requireObject(entry, `dev[${String(index)}]`);
    const id = requireInteger(record['question_id'], `dev[${String(index)}].question_id`);
    const db = requireString(record['db_id'], `dev[${String(index)}].db_id`);
    const question = requireString(record['question'], `dev[${String(index)}].question`);
    const evidence = typeof record['evidence'] === 'string' ? record['evidence'] : '';
    const sql = requireString(record['SQL'], `dev[${String(index)}].SQL`);
    const difficulty = requireString(record['difficulty'], `dev[${String(index)}].difficulty`) as Difficulty;
    return { question_id: id, db_id: db, question, evidence, SQL: sql, difficulty };
  });
}

export function parseTables(raw: unknown): Map<string, BirdTable> {
  if (!Array.isArray(raw)) throw new Error('dev_tables file must be a JSON array of tables');
  const entries: BirdTable[] = raw.map((value, index) => {
    const entry = requireObject(value, `dev_tables[${String(index)}]`);
    const dbId = requireString(entry['db_id'], `dev_tables[${String(index)}].db_id`);
    const tableNames = entry['table_names_original'] ?? entry['table_names'];
    const columnNames = entry['column_names_original'] ?? entry['column_names'];
    const columnNamesReadable = entry['column_names'];
    const tableNamesReadable = entry['table_names'];
    if (!Array.isArray(tableNames) || !Array.isArray(columnNames) || !Array.isArray(entry['column_types'])) {
      throw new Error(`dev_tables[${String(index)}] needs table_names, column_names and column_types arrays`);
    }
    if (!Array.isArray(columnNamesReadable) || !Array.isArray(tableNamesReadable) || !Array.isArray(entry['foreign_keys'])) {
      throw new Error(`dev_tables[${String(index)}] needs readable names and foreign_keys`);
    }
    return {
      db_id: dbId,
      tableNames: tableNames as string[],
      tableNamesReadable: tableNamesReadable as string[],
      columnNames: columnNames as [number, string][],
      columnNamesReadable: columnNamesReadable as [number, string][],
      columnTypes: entry['column_types'] as string[],
      foreignKeys: entry['foreign_keys'] as [number, number][],
    };
  });
  return new Map(entries.map((entry) => [entry.db_id, entry]));
}

interface ParsedSemanticArtifact {
  readonly model: string;
  readonly corpusDigest: string;
  readonly sliceDigest: string;
  readonly arms: Readonly<Record<ArmName, { readonly passed: number; readonly total: number; readonly cases: readonly { id: number; passed: boolean; sql?: string }[] }>>;
}

function parseSemanticArtifact(raw: unknown, label: string): ParsedSemanticArtifact {
  const record = requireObject(raw, `${label} artifact`);
  const model = requireString(record['model'], `${label}.model`);
  const corpusDigest = requireString(record['corpusDigest'], `${label}.corpusDigest`);
  const slice = requireObject(record['slice'], `${label}.slice`);
  const sliceDigestValue = requireString(slice['digest'], `${label}.slice.digest`);
  const rawArms = record['arms'];
  if (!Array.isArray(rawArms)) throw new Error(`${label}.arms must be an array`);
  const arms: Partial<Record<ArmName, { passed: number; total: number; cases: { id: number; passed: boolean; sql?: string }[] }>> = {};
  for (let index = 0; index < rawArms.length; index += 1) {
    const arm = requireObject(rawArms[index], `${label}.arms[${String(index)}]`);
    const name = requireString(arm['arm'], `${label}.arms[${String(index)}].arm`);
    if (!(ARM_NAMES as readonly string[]).includes(name)) throw new Error(`${label} has unknown arm ${name}`);
    if (arms[name as ArmName] !== undefined) throw new Error(`${label} repeats arm ${name}`);
    const total = requireInteger(arm['total'], `${label}.${name}.total`);
    const passed = requireInteger(arm['passed'], `${label}.${name}.passed`);
    const rawCases = arm['cases'];
    if (!Array.isArray(rawCases)) throw new Error(`${label}.${name}.cases must be an array`);
    const cases = rawCases.map((item, caseIndex) => {
      const entry = requireObject(item, `${label}.${name}.cases[${String(caseIndex)}]`);
      const id = requireInteger(entry['questionId'], `${label}.${name}.cases[${String(caseIndex)}].questionId`);
      if (typeof entry['passed'] !== 'boolean') throw new Error(`${label}.${name}.cases[${String(caseIndex)}].passed must be a boolean`);
      const sql = typeof entry['sql'] === 'string' ? entry['sql'] : undefined;
      return { id, passed: entry['passed'], ...(sql === undefined ? {} : { sql }) };
    });
    arms[name as ArmName] = { passed, total, cases };
  }
  for (const name of ARM_NAMES) {
    if (arms[name] === undefined) throw new Error(`${label} is missing arm ${name}`);
  }
  return { model, corpusDigest, sliceDigest: sliceDigestValue, arms: arms as ParsedSemanticArtifact['arms'] };
}

function failedCasesFor(
  label: string,
  arm: ParsedSemanticArtifact['arms'][ArmName],
  sliceIds: ReadonlySet<number>,
): RebucketArm {
  if (arm.total !== arm.cases.length) {
    throw new Error(`${label}: total ${String(arm.total)} does not match ${String(arm.cases.length)} cases`);
  }
  const seen = new Set<number>();
  const failures: RebucketCase[] = [];
  let passed = 0;
  for (const item of arm.cases) {
    if (!sliceIds.has(item.id)) throw new Error(`${label}: case ${String(item.id)} is not in the frozen slice`);
    if (seen.has(item.id)) throw new Error(`${label}: case ${String(item.id)} appears twice`);
    seen.add(item.id);
    if (item.passed) {
      passed += 1;
      continue;
    }
    failures.push({ id: item.id, passed: false, ...(item.sql === undefined ? {} : { sql: item.sql }) });
  }
  if (seen.size !== sliceIds.size) throw new Error(`${label}: ${String(seen.size)} cases joined against ${String(sliceIds.size)} slice questions`);
  if (passed !== arm.passed) throw new Error(`${label}: passed count ${String(arm.passed)} disagrees with ${String(passed)} passed cases`);
  return { passed, total: arm.total, failures };
}

export interface BuildOptions {
  readonly databases?: number;
  readonly perDatabase?: number;
  readonly chatSha256?: string;
  readonly reasonerSha256?: string;
}

/**
 * Join the slice with the two artifacts into the committed derived artifact.
 *
 * A tiny corpus can be passed with `databases`/`perDatabase`; the frozen digests are checked by
 * the CLI, not here, because tests exercise the same join on fixtures that cannot have them.
 */
export function buildRebucketArtifact(
  devRaw: unknown,
  tablesRaw: unknown,
  chatRaw: unknown,
  reasonerRaw: unknown,
  options: BuildOptions = {},
): RebucketArtifact {
  const questions = parseQuestions(devRaw);
  const tables = parseTables(tablesRaw);
  const selected = selectSlice(questions, tables, {
    databases: options.databases ?? SLICE_DATABASES,
    perDatabase: options.perDatabase ?? SLICE_PER_DATABASE,
  });
  const digest = sliceDigest(selected);
  const corpusDigest = questionDigest(questions);
  const selectedIds = selected.map((item) => item.question_id);
  const sliceIds = new Set(selectedIds);
  const databases = sliceDatabases(selected);
  const chat = parseSemanticArtifact(chatRaw, 'chat');
  const reasoner = parseSemanticArtifact(reasonerRaw, 'reasoner');
  for (const [label, parsed] of [['chat', chat], ['reasoner', reasoner]] as const) {
    if (parsed.sliceDigest !== digest) {
      throw new Error(`${label} artifact was taken on slice digest ${parsed.sliceDigest}, the dev file selects ${digest}`);
    }
    if (parsed.corpusDigest !== corpusDigest) {
      throw new Error(`${label} artifact was taken on corpus digest ${parsed.corpusDigest}, the dev file has ${corpusDigest}`);
    }
  }
  const armMap = (label: string, parsed: ParsedSemanticArtifact): Readonly<Record<ArmName, RebucketArm>> => ({
    schema: failedCasesFor(`${label}.schema`, parsed.arms.schema, sliceIds),
    guide: failedCasesFor(`${label}.guide`, parsed.arms.guide, sliceIds),
    inline: failedCasesFor(`${label}.inline`, parsed.arms.inline, sliceIds),
  });
  const selectedById = new Map(selected.map((item) => [item.question_id, item]));
  return {
    schemaVersion: 1,
    kind: 'bird-slice-rebucket',
    note: NOTE,
    slice: {
      digest,
      corpusDigest,
      databases,
      questionIds: selectedIds,
      perDatabase: options.perDatabase ?? SLICE_PER_DATABASE,
    },
    questions: selectedIds.map((id) => {
      const item = selectedById.get(id) as BirdQuestion;
      return {
        id,
        db: item.db_id,
        difficulty: item.difficulty,
        question: item.question,
        evidence: item.evidence,
        gold: item.SQL,
      };
    }),
    runs: {
      chat: {
        model: chat.model,
        run: RUN_META.chat.run,
        artifactSha256: options.chatSha256 ?? '',
        arms: armMap('chat', chat),
      },
      reasoner: {
        model: reasoner.model,
        run: RUN_META.reasoner.run,
        artifactSha256: options.reasonerSha256 ?? '',
        arms: armMap('reasoner', reasoner),
      },
    },
  };
}

/** Validate a committed re-bucket artifact so a drifted file fails before any census is printed. */
export function validateRebucketArtifact(raw: unknown): RebucketArtifact {
  const record = requireObject(raw, 'rebucket artifact');
  if (record['schemaVersion'] !== 1) throw new Error('rebucket artifact schemaVersion must be 1');
  if (record['kind'] !== 'bird-slice-rebucket') throw new Error('rebucket artifact kind must be bird-slice-rebucket');
  const note = requireString(record['note'], 'rebucket artifact note');
  const slice = requireObject(record['slice'], 'rebucket artifact slice');
  const digest = requireString(slice['digest'], 'slice.digest');
  if (!/^[0-9a-f]{16}$/.test(digest)) throw new Error('slice.digest must be a 16-character hex digest');
  const corpusDigest = requireString(slice['corpusDigest'], 'slice.corpusDigest');
  const databases = slice['databases'];
  if (!Array.isArray(databases) || databases.length === 0 || !databases.every((item) => typeof item === 'string')) {
    throw new Error('slice.databases must be a non-empty array of strings');
  }
  const questionIds = slice['questionIds'];
  if (!Array.isArray(questionIds)) throw new Error('slice.questionIds must be an array');
  const ids = questionIds.map((value, index) => requireInteger(value, `slice.questionIds[${String(index)}]`));
  if (new Set(ids).size !== ids.length) throw new Error('slice.questionIds must not repeat');
  const perDatabase = requireInteger(slice['perDatabase'], 'slice.perDatabase');
  if (perDatabase < 1) throw new Error('slice.perDatabase must be a positive integer');
  const rawQuestions = record['questions'];
  if (!Array.isArray(rawQuestions)) throw new Error('rebucket artifact questions must be an array');
  const idSet = new Set(ids);
  const questions: RebucketQuestion[] = rawQuestions.map((value, index) => {
    const item = requireObject(value, `questions[${String(index)}]`);
    const id = requireInteger(item['id'], `questions[${String(index)}].id`);
    if (!idSet.has(id)) throw new Error(`questions[${String(index)}].id ${String(id)} is not in slice.questionIds`);
    return {
      id,
      db: requireString(item['db'], `questions[${String(index)}].db`),
      difficulty: requireString(item['difficulty'], `questions[${String(index)}].difficulty`),
      question: requireString(item['question'], `questions[${String(index)}].question`),
      evidence: requireString(item['evidence'], `questions[${String(index)}].evidence`),
      gold: requireString(item['gold'], `questions[${String(index)}].gold`),
    };
  });
  if (questions.length !== ids.length) throw new Error(`questions length ${String(questions.length)} does not match ${String(ids.length)} slice ids`);
  if (new Set(questions.map((item) => item.id)).size !== questions.length) throw new Error('questions repeat a question id');
  const runsRaw = requireObject(record['runs'], 'rebucket artifact runs');
  const run = (name: RunName): RebucketRun => {
    const value = requireObject(runsRaw[name], `runs.${name}`);
    const model = requireString(value['model'], `runs.${name}.model`);
    const runId = requireInteger(value['run'], `runs.${name}.run`);
    const artifactSha256 = requireString(value['artifactSha256'], `runs.${name}.artifactSha256`);
    if (!/^[0-9a-f]{64}$/.test(artifactSha256)) throw new Error(`runs.${name}.artifactSha256 must be a 64-character hex digest`);
    const armsRaw = requireObject(value['arms'], `runs.${name}.arms`);
    const arms = {} as Record<ArmName, RebucketArm>;
    for (const armName of ARM_NAMES) {
      const arm = requireObject(armsRaw[armName], `runs.${name}.arms.${armName}`);
      const passed = requireInteger(arm['passed'], `runs.${name}.arms.${armName}.passed`);
      const total = requireInteger(arm['total'], `runs.${name}.arms.${armName}.total`);
      if (passed > total) throw new Error(`runs.${name}.arms.${armName}.passed exceeds total`);
      const rawFailures = arm['failures'];
      if (!Array.isArray(rawFailures)) throw new Error(`runs.${name}.arms.${armName}.failures must be an array`);
      const seen = new Set<number>();
      const failures = rawFailures.map((entry, index) => {
        const failure = requireObject(entry, `runs.${name}.arms.${armName}.failures[${String(index)}]`);
        const id = requireInteger(failure['id'], `runs.${name}.arms.${armName}.failures[${String(index)}].id`);
        if (!idSet.has(id)) throw new Error(`runs.${name}.arms.${armName} failure ${String(id)} is not in the slice`);
        if (seen.has(id)) throw new Error(`runs.${name}.arms.${armName} repeats failure ${String(id)}`);
        seen.add(id);
        if (failure['passed'] !== false) throw new Error(`runs.${name}.arms.${armName} failure ${String(id)} must have passed false`);
        const sql = failure['sql'];
        if (sql !== undefined && typeof sql !== 'string') {
          throw new Error(`runs.${name}.arms.${armName} failure ${String(id)} sql must be a string when present`);
        }
        return { id, passed: false as const, ...(sql === undefined ? {} : { sql }) };
      });
      if (failures.length !== total - passed) {
        throw new Error(`runs.${name}.arms.${armName}: ${String(failures.length)} failures do not match total-passed ${String(total - passed)}`);
      }
      if (seen.size !== ids.length - passed) {
        throw new Error(`runs.${name}.arms.${armName}: failures do not cover the ${String(ids.length - passed)} non-passed slice questions`);
      }
      arms[armName] = { passed, total, failures };
    }
    return { model, run: runId, artifactSha256, arms };
  };
  const runs = { chat: run('chat'), reasoner: run('reasoner') };
  return {
    schemaVersion: 1,
    kind: 'bird-slice-rebucket',
    note,
    slice: { digest, corpusDigest, databases: databases as string[], questionIds: ids, perDatabase },
    questions,
    runs,
  };
}

export function loadRebucketArtifact(path: string): RebucketArtifact {
  return validateRebucketArtifact(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

export interface FreezeArgs {
  readonly dev: string;
  readonly tables: string;
  readonly chat: string;
  readonly reasoner: string;
  readonly out: string;
}

export function parseFreezeArgs(argv: readonly string[]): FreezeArgs {
  let dev: string | undefined;
  let tables: string | undefined;
  let chat: string | undefined;
  let reasoner: string | undefined;
  let out = DEFAULT_OUT;
  const valueAfter = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--dev':
        dev = valueAfter(flag, index);
        index += 1;
        break;
      case '--tables':
        tables = valueAfter(flag, index);
        index += 1;
        break;
      case '--chat':
        chat = valueAfter(flag, index);
        index += 1;
        break;
      case '--reasoner':
        reasoner = valueAfter(flag, index);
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
  if (dev === undefined || tables === undefined || chat === undefined || reasoner === undefined) {
    throw new Error('--dev, --tables, --chat and --reasoner are required');
  }
  return { dev, tables, chat, reasoner, out };
}

function resolvePath(path: string): string {
  return isAbsolute(path) ? path : resolve(ROOT, path);
}

function readRequired(path: string): Buffer {
  const resolved = resolvePath(path);
  if (!existsSync(resolved)) throw new Error(`missing ${resolved}`);
  return readFileSync(resolved);
}

export interface FreezeExpectations {
  readonly sliceDigest: string;
  readonly corpusDigest: string;
  readonly questions: number;
}

export const FROZEN_EXPECTATIONS: FreezeExpectations = {
  sliceDigest: FROZEN_SLICE_DIGEST,
  corpusDigest: FROZEN_CORPUS_DIGEST,
  questions: 60,
};

export interface FreezeSliceOptions {
  readonly databases?: number;
  readonly perDatabase?: number;
}

export function freezeFromFiles(
  args: FreezeArgs,
  outPath = args.out,
  expected: FreezeExpectations = FROZEN_EXPECTATIONS,
  slice: FreezeSliceOptions = {},
): RebucketArtifact {
  const devBytes = readRequired(args.dev);
  const tablesBytes = readRequired(args.tables);
  const chatBytes = readRequired(args.chat);
  const reasonerBytes = readRequired(args.reasoner);
  const artifact = buildRebucketArtifact(
    JSON.parse(devBytes.toString('utf8')) as unknown,
    JSON.parse(tablesBytes.toString('utf8')) as unknown,
    JSON.parse(chatBytes.toString('utf8')) as unknown,
    JSON.parse(reasonerBytes.toString('utf8')) as unknown,
    { chatSha256: sha256(chatBytes), reasonerSha256: sha256(reasonerBytes), ...slice },
  );
  if (artifact.slice.digest !== expected.sliceDigest) {
    throw new Error(`slice digest ${artifact.slice.digest} is not the frozen ${expected.sliceDigest}`);
  }
  if (artifact.slice.corpusDigest !== expected.corpusDigest) {
    throw new Error(`corpus digest ${artifact.slice.corpusDigest} is not the frozen ${expected.corpusDigest}`);
  }
  if (artifact.slice.questionIds.length !== expected.questions) {
    throw new Error(`frozen slice holds ${String(artifact.slice.questionIds.length)} questions, expected ${String(expected.questions)}`);
  }
  const target = resolvePath(outPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

export function main(
  argv: readonly string[],
  expected: FreezeExpectations = FROZEN_EXPECTATIONS,
  slice: FreezeSliceOptions = {},
): number {
  const args = parseFreezeArgs(argv);
  const artifact = freezeFromFiles(args, args.out, expected, slice);
  console.log(
    `bird slice freeze: ${String(artifact.slice.questionIds.length)} questions from ${artifact.slice.databases.join(', ')}, ` +
      `slice ${artifact.slice.digest}, corpus ${artifact.slice.corpusDigest}`,
  );
  for (const name of ['chat', 'reasoner'] as const) {
    const run = artifact.runs[name];
    const parts = ARM_NAMES.map((arm) => `${arm} ${String(run.arms[arm].passed)}/${String(run.arms[arm].total)}`);
    console.log(`  ${name} (${run.model}, run ${String(run.run)}): ${parts.join(', ')}`);
  }
  console.log(`  wrote ${args.out}`);
  return 0;
}

export function runCli(): number {
  try {
    return main(process.argv.slice(2));
  } catch (error) {
    console.error(`bird slice freeze: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => runCli());
