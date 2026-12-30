/**
 * The round-468 pre-registered predicate arm, exercised without a model call.
 *
 * A scripted provider, a stub lookup and, for the end-to-end paths, the real SQLite oracle drive
 * the protocol the round-467 registration fixed: the committed registration and frozen artifact
 * agree on both digests, the slice and full-dev stages are gated by the registered caps and
 * `--slice-cleared`, the deterministic block is the only prompt difference between the paired
 * arms, EX is judged with the official set comparison, exact McNemar applies the registered bar,
 * and the SQLite-backed lookup grounds literals with exact then token-substring queries.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import {
  DEFAULT_ARTIFACT,
  DEFAULT_DATA_DIR,
  DEFAULT_EXPECTED_DIGESTS,
  DEFAULT_OUT,
  DEFAULT_PREARM,
  STAGES,
  decidePredicateVerdict,
  groundingTokens,
  loadArtifact,
  loadRegistration,
  main,
  oracleLookup,
  parseArgs,
  providerFromEnv,
  questionsForStage,
  resolveDataDir,
  runCli,
  runPredicateArm,
  schemaOfContext,
  stageGate,
  verifyFrozenSlice,
} from '../eval/bird/predicate-arm.js';
import type { PredicateMetrics, Registration } from '../eval/bird/predicate-arm.js';
import {
  MAX_STORED_SPELLINGS,
  PREDICATE_BLOCK_LEAD,
} from '../eval/bird/evidence-predicate.js';
import {
  BAR_ALPHA,
  BLOCK_MAX_CHARS,
  FULL_BAR_PP,
  FULL_CAP_CNY,
  FULL_DEV_N,
  MECHANISM_ID,
  SAFETY_MULTIPLE,
  SLICE_BAR_PP,
  SLICE_CAP_CNY,
} from '../eval/bird/slice-rebucket.js';
import {
  FROZEN_CORPUS_DIGEST,
  FROZEN_SLICE_DIGEST,
  parseQuestions,
  parseTables,
} from '../eval/bird/slice-freeze.js';
import { loadQuestionSet, questionDigest } from '../eval/bird/data.js';
import type { BirdQuestion, BirdTable } from '../eval/bird/data.js';
import {
  birdPredicatePrompt,
  birdSchemaPrompt,
  modelFromBirdTable,
  selectSlice,
  sliceDigest,
} from '../eval/semantic-bird.js';
import type { BirdDatabaseContext } from '../eval/semantic-bird.js';
import { billOf } from '../eval/price.js';
import { ROOT } from '../eval/run.js';

const QUESTIONS_RAW = [
  {
    question_id: 1001,
    db_id: 'alpha',
    question: 'Which items are expensive and named apple?',
    evidence: "score above 10 refers to score > 10; label apple refers to name = 'apple'",
    SQL: "SELECT name FROM items WHERE score > 10 AND name = 'Apple'",
    difficulty: 'simple',
  },
  {
    question_id: 1002,
    db_id: 'alpha',
    question: 'Which named banana lack a tag?',
    evidence: "missing tag refers to tag_id is null; banana refers to name = 'banana'",
    SQL: "SELECT name FROM items WHERE tag_id IS NULL AND name = 'Banana'",
    difficulty: 'moderate',
  },
  {
    question_id: 1003,
    db_id: 'alpha',
    question: 'Broken gold?',
    evidence: '',
    SQL: 'SELECT * FROM missing_table',
    difficulty: 'challenging',
  },
];

const TABLES_RAW = [
  {
    db_id: 'alpha',
    table_names_original: ['items', 'tags'],
    table_names: ['items', 'tags'],
    column_names_original: [
      [-1, '*'],
      [0, 'id'],
      [0, 'name'],
      [0, 'score'],
      [0, 'tag_id'],
      [1, 'id'],
      [1, 'label'],
    ],
    column_names: [
      [-1, '*'],
      [0, 'id'],
      [0, 'name'],
      [0, 'score'],
      [0, 'tag id'],
      [1, 'id'],
      [1, 'label'],
    ],
    column_types: ['text', 'integer', 'text', 'real', 'integer', 'integer', 'text'],
    foreign_keys: [[4, 5]],
  },
];

const PARSED_QUESTIONS = parseQuestions(QUESTIONS_RAW);
const PARSED_TABLES = parseTables(TABLES_RAW);
const FIXTURE_SLICE = selectSlice(PARSED_QUESTIONS, PARSED_TABLES);
const FIXTURE_SLICE_IDS = FIXTURE_SLICE.map((question) => question.question_id);
const FIXTURE_SLICE_DIGEST = sliceDigest(FIXTURE_SLICE);
const FIXTURE_CORPUS_DIGEST = questionDigest(PARSED_QUESTIONS);
const FIXTURE_EXPECTED = { sliceDigest: FIXTURE_SLICE_DIGEST, corpusDigest: FIXTURE_CORPUS_DIGEST };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'predicate-arm-'));
  dirs.push(dir);
  return dir;
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
}

function fixtureRegistrationRaw(): Record<string, any> {
  const raw = readJson(join(ROOT, DEFAULT_PREARM));
  raw.ceiling.sliceDigest = FIXTURE_SLICE_DIGEST;
  raw.ceiling.corpusDigest = FIXTURE_CORPUS_DIGEST;
  raw.bar.sliceN = FIXTURE_SLICE_IDS.length;
  raw.bar.fullDev.n = FIXTURE_SLICE_IDS.length;
  return raw;
}

function writeRegistration(dir: string, raw: Record<string, any> = fixtureRegistrationRaw()): string {
  const path = join(dir, 'prearm.json');
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
  return path;
}

function artifactRaw(mutate?: (raw: Record<string, any>) => void): Record<string, any> {
  const ids = [...FIXTURE_SLICE_IDS];
  const questions = FIXTURE_SLICE.map((question) => ({
    id: question.question_id,
    db: question.db_id,
    difficulty: question.difficulty,
    question: question.question,
    evidence: question.evidence,
    gold: question.SQL,
  }));
  const runs = (model: string) => ({
    model,
    run: 1,
    artifactSha256: 'a'.repeat(64),
    arms: {
      schema: {
        passed: 1,
        total: FIXTURE_SLICE.length,
        failures: [
          { id: 1002, passed: false, sql: 'SELECT 1' },
          { id: 1003, passed: false, sql: 'SELECT 2' },
        ],
      },
      guide: { passed: FIXTURE_SLICE.length, total: FIXTURE_SLICE.length, failures: [] },
      inline: { passed: FIXTURE_SLICE.length, total: FIXTURE_SLICE.length, failures: [] },
    },
  });
  const raw: Record<string, any> = {
    schemaVersion: 1,
    kind: 'bird-slice-rebucket',
    note: 'fixture',
    slice: {
      digest: FIXTURE_SLICE_DIGEST,
      corpusDigest: FIXTURE_CORPUS_DIGEST,
      databases: ['alpha'],
      questionIds: ids,
      perDatabase: 20,
    },
    questions,
    runs: { chat: runs('deepseek-chat'), reasoner: runs('deepseek-reasoner') },
  };
  mutate?.(raw);
  return raw;
}

function writeArtifact(dir: string, raw: Record<string, any> = artifactRaw()): string {
  const path = join(dir, 'artifact.json');
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
  return path;
}

function sqliteFixture(dataDir: string): void {
  mkdirSync(join(dataDir, 'dev_databases', 'alpha'), { recursive: true });
  const file = join(dataDir, 'dev_databases', 'alpha', 'alpha.sqlite');
  const script = [
    'import sqlite3',
    `c = sqlite3.connect(${JSON.stringify(file)})`,
    'c.executescript("CREATE TABLE items(id INTEGER, name TEXT, score REAL, tag_id INTEGER); '
      + 'CREATE TABLE tags(id INTEGER, label TEXT); '
      + "INSERT INTO items VALUES (1, 'Apple', 15, 1), (2, 'Banana', 5, NULL), (3, 'Apricot', 25, NULL); "
      + "INSERT INTO tags VALUES (1, 'fruit');\")",
    'c.commit()',
    'c.close()',
  ].join('\n');
  execFileSync('python3', ['-c', script]);
}

function writeData(dataDir: string, questions: unknown = QUESTIONS_RAW): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'dev.json'), `${JSON.stringify(questions)}\n`);
  writeFileSync(join(dataDir, 'dev_tables.json'), `${JSON.stringify(TABLES_RAW)}\n`);
  sqliteFixture(dataDir);
}

interface FixturePaths {
  readonly dir: string;
  readonly prearm: string;
  readonly artifact: string;
  readonly dataDir: string;
  readonly out: string;
  readonly registration: Registration;
}

function fixture(): FixturePaths {
  const dir = workspace();
  const prearm = writeRegistration(dir);
  const artifact = writeArtifact(dir);
  const dataDir = join(dir, 'data');
  writeData(dataDir);
  return {
    dir,
    prearm,
    artifact,
    dataDir,
    out: join(dir, 'out', 'predicate-arm.json'),
    registration: loadRegistration(prearm, FIXTURE_EXPECTED),
  };
}

function contextOf(): BirdDatabaseContext {
  const table = parseTables(TABLES_RAW).get('alpha') as BirdTable;
  return { db: 'alpha', model: modelFromBirdTable('alpha', table), notes: new Map() };
}

function stubLookup(table: string, column: string, literal: string): readonly string[] {
  if (table === 'items' && column === 'name' && literal === 'apple') return ['Apple'];
  if (table === 'items' && column === 'name' && literal === 'banana') return ['Banana'];
  return [];
}

function userContent(request: { messages: LlmRequest['messages'] }): string {
  return request.messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n');
}

function echoProvider(
  handler: (content: string, request: LlmRequest) => string,
  model = 'deepseek-chat',
): { id: string; model: string; requests: LlmRequest[]; complete: LlmProvider['complete'] } {
  const requests: LlmRequest[] = [];
  return {
    id: 'scripted',
    model,
    requests,
    complete: async (request) => {
      requests.push(request);
      return {
        text: handler(userContent(request), request),
        model,
        usage: { promptTokens: 100, completionTokens: 5, cachedPromptTokens: 20 },
      };
    },
  };
}

const GOLD_ONE = "SELECT name FROM items WHERE score > 10 AND name = 'Apple'";
const GOLD_TWO = "SELECT name FROM items WHERE tag_id IS NULL AND name = 'Banana'";
const BASE_ONE = 'SELECT name FROM items WHERE score > 10';
const BASE_TWO = 'SELECT name FROM items';

const STUB_ROWS: Readonly<Record<string, readonly (readonly unknown[])[]>> = {
  [GOLD_ONE]: [['Apple']],
  [GOLD_TWO]: [['Banana']],
  [BASE_ONE]: [['Apple'], ['Apricot']],
  [BASE_TWO]: [['Apple'], ['Banana'], ['Apricot']],
  "SELECT name FROM items WHERE score > 10 AND name = 'Apricot'": [['Apricot']],
};

function stubDbLookup(_db: string, table: string, column: string, literal: string): readonly string[] {
  return stubLookup(table, column, literal);
}

function stubExecute(db: string, sql: string): Promise<{ ok: boolean; rows?: readonly (readonly unknown[])[]; error?: string }> {
  if (sql.includes('missing_table')) return Promise.resolve({ ok: false, error: 'no such table: missing_table' });
  const rows = STUB_ROWS[sql];
  if (rows === undefined) return Promise.resolve({ ok: false, error: `unexpected sql on ${db}: ${sql}` });
  return Promise.resolve({ ok: true, rows });
}

function armProvider(): ReturnType<typeof echoProvider> {
  return echoProvider((content) => {
    const treatment = content.includes(PREDICATE_BLOCK_LEAD);
    if (content.includes('Which items are expensive')) return treatment ? GOLD_ONE : BASE_ONE;
    if (content.includes('Which named banana')) return treatment ? GOLD_TWO : BASE_TWO;
    return 'SELECT 1';
  });
}

describe('committed registration and frozen artifact', () => {
  it('loads the committed pre-registration with the registered keys, bars and caps', () => {
    const registration = loadRegistration(join(ROOT, DEFAULT_PREARM));
    expect(registration).toEqual({
      mechanism: MECHANISM_ID,
      callsPerQuestion: 1,
      blockMaxChars: BLOCK_MAX_CHARS,
      blockTokensPerQuestion: 150,
      sliceDigest: FROZEN_SLICE_DIGEST,
      corpusDigest: FROZEN_CORPUS_DIGEST,
      baselineArm: 'chat schema',
      sliceN: 60,
      sliceMinDeltaPp: SLICE_BAR_PP,
      alpha: BAR_ALPHA,
      minDiscordantNetWins: 6,
      fullDevN: FULL_DEV_N,
      fullMinDeltaPp: FULL_BAR_PP,
      fullAlpha: BAR_ALPHA,
      fullNetWins: 16,
      pairedSliceCny: 0.1134,
      pairedSliceSafetyCny: 0.1701,
      sliceCapCny: SLICE_CAP_CNY,
      pairedFullDevCny: 2.8955,
      pairedFullDevSafetyCny: 4.3433,
      fullCapCny: FULL_CAP_CNY,
      safetyMultiple: SAFETY_MULTIPLE,
    });
    expect(DEFAULT_EXPECTED_DIGESTS).toEqual({ sliceDigest: FROZEN_SLICE_DIGEST, corpusDigest: FROZEN_CORPUS_DIGEST });
  });

  it('pins the committed frozen slice artifact to the registered digests and sixty questions', () => {
    const registration = loadRegistration(join(ROOT, DEFAULT_PREARM));
    const artifact = loadArtifact(join(ROOT, DEFAULT_ARTIFACT));
    expect(artifact.slice.digest).toBe(registration.sliceDigest);
    expect(artifact.slice.corpusDigest).toBe(registration.corpusDigest);
    expect(artifact.questions).toHaveLength(registration.sliceN);
    expect(artifact.slice.questionIds).toEqual(artifact.questions.map((question) => question.id));
    expect(() => loadArtifact(join(ROOT, 'eval/baseline/missing-artifact.json'))).toThrow(/missing frozen slice artifact/);
  });

  it('refuses every malformed registration with the field named', () => {
    const dir = workspace();
    const base = fixtureRegistrationRaw();
    const bad = (mutate: (raw: Record<string, any>) => void): string => {
      const raw = JSON.parse(JSON.stringify(base)) as Record<string, any>;
      mutate(raw);
      return writeRegistration(workspace(), raw);
    };
    expect(() => loadRegistration(join(dir, 'missing.json'), FIXTURE_EXPECTED)).toThrow(/missing pre-registration/);
    const invalid = join(dir, 'invalid.json');
    writeFileSync(invalid, '{');
    expect(() => loadRegistration(invalid, FIXTURE_EXPECTED)).toThrow(/not valid JSON/);
    const arrayJson = join(dir, 'array.json');
    writeFileSync(arrayJson, '[]');
    expect(() => loadRegistration(arrayJson, FIXTURE_EXPECTED)).toThrow(/pre-registration must be an object/);
    expect(() => loadRegistration(bad((raw) => delete raw['arm']), FIXTURE_EXPECTED)).toThrow(/^arm must be an object$/);
    expect(() => loadRegistration(bad((raw) => { raw['arm']['id'] = 'other'; }), FIXTURE_EXPECTED)).toThrow(/arm\.id is other, expected evidence-predicate-recovery/);
    expect(() => loadRegistration(bad((raw) => { raw['arm']['callsPerQuestion'] = 2; }), FIXTURE_EXPECTED)).toThrow(/callsPerQuestion must be 1/);
    expect(() => loadRegistration(bad((raw) => { raw['arm']['callsPerQuestion'] = 'x'; }), FIXTURE_EXPECTED)).toThrow(/callsPerQuestion must be an integer/);
    expect(() => loadRegistration(bad((raw) => { raw['arm']['blockMaxChars'] = 500; }), FIXTURE_EXPECTED)).toThrow(/blockMaxChars is 500, expected 600/);
    expect(() => loadRegistration(bad((raw) => { raw['arm']['blockTokensPerQuestion'] = 0; }), FIXTURE_EXPECTED)).toThrow(/blockTokensPerQuestion must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['ceiling']['sliceDigest'] = '0'.repeat(16); }), FIXTURE_EXPECTED)).toThrow(/ceiling\.sliceDigest is 0000000000000000/);
    expect(() => loadRegistration(bad((raw) => { raw['ceiling']['corpusDigest'] = '0'.repeat(16); }), FIXTURE_EXPECTED)).toThrow(/ceiling\.corpusDigest is 0000000000000000/);
    expect(() => loadRegistration(bad((raw) => { raw['ceiling']['baselineArm'] = 'guide'; }), FIXTURE_EXPECTED)).toThrow(/baselineArm is guide, expected chat schema/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['metric'] = 'QEX'; }), FIXTURE_EXPECTED)).toThrow(/bar\.metric is QEX, expected EX/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['sliceN'] = 0; }), FIXTURE_EXPECTED)).toThrow(/bar\.sliceN must be a positive integer/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['sliceN'] = 2.5; }), FIXTURE_EXPECTED)).toThrow(/bar\.sliceN must be an integer/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['alpha'] = 1; }), FIXTURE_EXPECTED)).toThrow(/bar\.alpha must be between 0 and 1/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['minDeltaPp'] = 0; }), FIXTURE_EXPECTED)).toThrow(/bar\.minDeltaPp must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['minDiscordantNetWins'] = 1.5; }), FIXTURE_EXPECTED)).toThrow(/bar\.minDiscordantNetWins must be an integer/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['fullDev']['n'] = 0; }), FIXTURE_EXPECTED)).toThrow(/bar\.fullDev\.n must be a positive integer/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['fullDev']['minDeltaPp'] = 0; }), FIXTURE_EXPECTED)).toThrow(/bar\.fullDev\.minDeltaPp must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['fullDev']['alpha'] = 0; }), FIXTURE_EXPECTED)).toThrow(/bar\.fullDev\.alpha must be between 0 and 1/);
    expect(() => loadRegistration(bad((raw) => { raw['bar']['fullDev']['netWins'] = 0; }), FIXTURE_EXPECTED)).toThrow(/bar\.fullDev\.netWins must be a positive integer/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['pairedSliceCny'] = 0; }), FIXTURE_EXPECTED)).toThrow(/cost\.pairedSliceCny must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['pairedSliceSafetyCny'] = 'x'; }), FIXTURE_EXPECTED)).toThrow(/cost\.pairedSliceSafetyCny must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['sliceCapCny'] = 0; }), FIXTURE_EXPECTED)).toThrow(/cost\.sliceCapCny must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['pairedFullDevCny'] = 0; }), FIXTURE_EXPECTED)).toThrow(/cost\.pairedFullDevCny must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['pairedFullDevSafetyCny'] = 0; }), FIXTURE_EXPECTED)).toThrow(/cost\.pairedFullDevSafetyCny must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['fullCapCny'] = 0; }), FIXTURE_EXPECTED)).toThrow(/cost\.fullCapCny must be a positive number/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['safetyMultiple'] = 0.5; }), FIXTURE_EXPECTED)).toThrow(/cost\.safetyMultiple must be at least 1/);
    expect(() => loadRegistration(bad((raw) => { raw['cost']['safetyMultiple'] = 'x'; }), FIXTURE_EXPECTED)).toThrow(/cost\.safetyMultiple must be a finite number/);
  });
});

describe('frozen slice verification and stage selection', () => {
  it('verifies the fixture dev corpus against the frozen artifact and refuses each drift', () => {
    const dir = workspace();
    const dataDir = join(dir, 'data');
    writeData(dataDir);
    const set = loadQuestionSet(join(dataDir, 'dev.json'));
    const tables = parseTables(TABLES_RAW);
    const artifact = loadArtifact(writeArtifact(dir));
    expect(set.digest).toBe(FIXTURE_CORPUS_DIGEST);
    expect(verifyFrozenSlice(artifact, set, tables).map((question) => question.question_id)).toEqual(FIXTURE_SLICE_IDS);

    const wrongCorpus = artifactRaw((raw) => {
      raw['slice']['corpusDigest'] = '1'.repeat(16);
    });
    expect(() => verifyFrozenSlice(loadArtifact(writeArtifact(dir, wrongCorpus)), set, tables)).toThrow(/dev corpus digest .* does not match the frozen/);

    const wrongSlice = artifactRaw((raw) => {
      raw['slice']['digest'] = '2'.repeat(16);
    });
    expect(() => verifyFrozenSlice(loadArtifact(writeArtifact(dir, wrongSlice)), set, tables)).toThrow(/dev selects slice digest .* the frozen artifact pins 2222222222222222/);

    const reversed = artifactRaw((raw) => {
      raw['slice']['questionIds'] = [...raw['slice']['questionIds']].reverse();
    });
    expect(() => verifyFrozenSlice(loadArtifact(writeArtifact(dir, reversed)), set, tables)).toThrow(/dev selects slice ids/);

    const wrongGold = artifactRaw((raw) => {
      raw['questions'][0]['gold'] = 'SELECT 1';
    });
    expect(() => verifyFrozenSlice(loadArtifact(writeArtifact(dir, wrongGold)), set, tables)).toThrow(/frozen question 1001 disagrees with BIRD dev/);
  });

  it('selects slice or full-dev questions and refuses a count that disagrees with the registration', () => {
    const dir = workspace();
    const dataDir = join(dir, 'data');
    writeData(dataDir);
    const set = loadQuestionSet(join(dataDir, 'dev.json'));
    const tables = parseTables(TABLES_RAW);
    const artifact = loadArtifact(writeArtifact(dir));
    const slice = verifyFrozenSlice(artifact, set, tables);
    const registration = loadRegistration(writeRegistration(dir), FIXTURE_EXPECTED);
    expect(questionsForStage('slice', set, slice, registration)).toHaveLength(3);
    expect(questionsForStage('full-dev', set, slice, registration)).toHaveLength(3);

    const badSlice = { ...registration, sliceN: 4 };
    expect(() => questionsForStage('slice', set, slice, badSlice)).toThrow(/slice holds 3 questions, the registration pins 4/);
    const badFull = { ...registration, fullDevN: 4 };
    expect(() => questionsForStage('full-dev', set, slice, badFull)).toThrow(/dev holds 3 questions, the registration pins 4/);
  });
});

describe('stage gate', () => {
  it('allows or refuses each stage with the registered safety projection and cap', () => {
    const registration = loadRegistration(join(ROOT, DEFAULT_PREARM));
    expect(stageGate(registration, 'slice', 0)).toMatchObject({
      stage: 'slice',
      questions: 60,
      projectedCny: 0.1134,
      safetyProjectedCny: 0.1701,
      capCny: 1,
      spentCny: 0,
      allowed: true,
    });
    expect(stageGate(registration, 'slice', 0)).not.toHaveProperty('reason');
    const refusedSlice = stageGate(registration, 'slice', 0.84);
    expect(refusedSlice.allowed).toBe(false);
    expect(refusedSlice.reason).toMatch(/spent 0\.84 \+ safety projection ¥0\.170 exceeds the ¥1\.00 cap/);
    expect(stageGate(registration, 'slice', 0.8299).allowed).toBe(true);
    expect(stageGate(registration, 'slice', 0.83).allowed).toBe(false);
    expect(stageGate(registration, 'full-dev', 5.65).allowed).toBe(true);
    const refusedFull = stageGate(registration, 'full-dev', 5.66);
    expect(refusedFull.allowed).toBe(false);
    expect(refusedFull.reason).toMatch(/safety projection ¥4\.34 exceeds the ¥10\.00 cap/);
    expect(refusedFull.projectedCny).toBe(2.8955);
    expect(stageGate(registration, 'slice', Number.NaN).allowed).toBe(false);
    expect(stageGate(registration, 'slice', -1).allowed).toBe(false);
  });
});

describe('parseArgs and providerFromEnv', () => {
  it('parses every flag and refuses unknown or malformed arguments', () => {
    expect(parseArgs(['--stage', 'slice'])).toEqual({
      stage: 'slice',
      spentCny: 0,
      sliceCleared: false,
      prearm: DEFAULT_PREARM,
      artifact: DEFAULT_ARTIFACT,
      out: DEFAULT_OUT,
      concurrency: 4,
    });
    expect(
      parseArgs([
        '--stage',
        'full-dev',
        '--spent',
        '1.5',
        '--slice-cleared',
        '--prearm',
        'p.json',
        '--artifact',
        'a.json',
        '--out',
        'o.json',
        '--data-dir',
        'd',
        '--concurrency',
        '8',
      ]),
    ).toEqual({
      stage: 'full-dev',
      spentCny: 1.5,
      sliceCleared: true,
      prearm: 'p.json',
      artifact: 'a.json',
      out: 'o.json',
      dataDir: 'd',
      concurrency: 8,
    });
    expect(STAGES).toEqual(['slice', 'full-dev']);
    expect(() => parseArgs([])).toThrow(/--stage is required/);
    expect(() => parseArgs(['--stage', 'nope'])).toThrow(/--stage must be one of/);
    expect(() => parseArgs(['--stage'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--stage', 'slice', '--spent', '-1'])).toThrow(/non-negative number/);
    expect(() => parseArgs(['--stage', 'slice', '--spent', 'x'])).toThrow(/non-negative number/);
    expect(() => parseArgs(['--stage', 'slice', '--concurrency', '0'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--stage', 'slice', '--concurrency', '1.5'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--stage', 'slice', '--wat'])).toThrow(/unrecognized argument: --wat/);
    expect(() => parseArgs(['--stage', 'slice', '--out'])).toThrow(/needs a value/);
  });

  it('builds the provider from the environment and refuses a missing key', () => {
    expect(() => providerFromEnv({})).toThrow(/predicate arm: no key\. Set LLM_API_KEY/);
    expect(() => providerFromEnv({ LLM_API_KEY: '' })).toThrow(/no key/);
    const direct = providerFromEnv({ LLM_API_KEY: 'k' });
    expect(direct.id).toBe('http');
    expect(direct.model).toBe('deepseek-chat');
    expect(providerFromEnv({ DEEPSEEK_API_KEY: 'k' }).model).toBe('deepseek-chat');
    const custom = providerFromEnv(
      { LLM_API_KEY: 'k', LLM_MODEL: 'custom-model', LLM_BASE_URL: 'http://127.0.0.1:1/v1' },
      (async () => {
        throw new Error('not called');
      }) as unknown as typeof fetch,
    );
    expect(custom.model).toBe('custom-model');
  });
});

describe('SQLite-backed lookup', () => {
  const row = (value: unknown): readonly unknown[] => [value];

  it('tokenizes literals by whitespace, drops wildcards, stopwords, short tokens and duplicates', () => {
    expect(groundingTokens('Angel of Mercy Angel a %x% 2014-01-01')).toEqual(['Angel', 'Mercy', '2014-01-01']);
    expect(groundingTokens('*')).toEqual([]);
    expect(groundingTokens('_')).toEqual([]);
  });

  it('queries exact lower-case matches first, dedupes strings, caches and falls back to token substrings', async () => {
    const run = vi.fn(async (_db: string, sql: string) => ({
      ok: true,
      columns: ['value'],
      rows: sql.includes("lower('Jim Pavelec')")
        ? [row('Jim Pavelec'), row(null), row('Jim Pavelec'), row('Jim')]
        : sql.includes("= lower('Angel of Mercy')")
          ? []
          : [row('Angel of Mercy'), row('Angel')],
      ms: 0,
    }));
    const lookup = oracleLookup({ run }, 'alpha');
    expect(await lookup('cards', 'name', 'Jim Pavelec')).toEqual(['Jim Pavelec', 'Jim']);
    const firstSql = run.mock.calls[0]?.[1] as string;
    expect(run.mock.calls[0]?.[0]).toBe('alpha');
    expect(firstSql).toContain('CAST("name" AS TEXT)');
    expect(firstSql).toContain('FROM "cards"');
    expect(firstSql).toContain(`lower("name") = lower('Jim Pavelec')`.replace('lower("name")', 'lower(CAST("name" AS TEXT))'));
    expect(firstSql).toContain(`LIMIT ${MAX_STORED_SPELLINGS}`);
    expect(await lookup('cards', 'name', 'jim pavelec')).toEqual(['Jim Pavelec', 'Jim']);
    expect(run).toHaveBeenCalledTimes(1);

    expect(await lookup('cards', 'name', 'Angel of Mercy')).toEqual(['Angel of Mercy', 'Angel']);
    expect(run.mock.calls[1]?.[1]).toContain("= lower('Angel of Mercy')");
    const fuzzySql = run.mock.calls[2]?.[1] as string;
    expect(fuzzySql).toContain("instr(lower(CAST(\"name\" AS TEXT)), lower('Angel')) > 0");
    expect(fuzzySql).toContain("instr(lower(CAST(\"name\" AS TEXT)), lower('Mercy')) > 0");
    expect(fuzzySql).not.toContain("lower('of')");
    expect(fuzzySql).toContain('ORDER BY LENGTH(CAST("name" AS TEXT)), value');

    const cache = new Map<string, readonly string[]>();
    const second = vi.fn(async () => ({ ok: true, columns: ['value'], rows: [row('x')], ms: 0 }));
    const otherDb = oracleLookup({ run: second }, 'beta', cache);
    expect(await otherDb('cards', 'name', 'x')).toEqual(['x']);
    expect(await otherDb('cards', 'name', 'x')).toEqual(['x']);
    expect(second).toHaveBeenCalledTimes(1);
    expect(await lookup('cards', 'name', 'Angel of Mercy')).toEqual(['Angel of Mercy', 'Angel']);
  });

  it('escapes identifiers and literals, skips the substring query for wildcard-only literals and tolerates failures', async () => {
    const run = vi.fn(async (_db: string, _sql: string) => ({ ok: true, columns: ['value'], rows: [row('a'), row('')], ms: 0 }));
    const lookup = oracleLookup({ run }, 'alpha');
    expect(await lookup('we"ird', 'col"x', "O'Brien")).toEqual(['a']);
    const sql = run.mock.calls[0]?.[1] as string;
    expect(sql).toContain('"we""ird"');
    expect(sql).toContain('"col""x"');
    expect(sql).toContain("lower('O''Brien')");
    expect(await lookup('cards', 'name', '*')).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);

    const failing = vi.fn(async () => ({ ok: false, columns: [], rows: [], ms: 0, error: 'boom' }));
    expect(await oracleLookup({ run: failing }, 'alpha')('cards', 'name', 'Angel of Mercy')).toEqual([]);
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

describe('prompts and context schema', () => {
  it('inserts the block between schema and question and keeps an empty block byte-identical', () => {
    const question = PARSED_QUESTIONS[0] as BirdQuestion;
    const context = contextOf();
    const baseline = birdSchemaPrompt(question, context);
    const empty = birdPredicatePrompt(question, context, '   ');
    expect(empty).toEqual(baseline);
    const block = `${PREDICATE_BLOCK_LEAD}\n- items.score (numeric) > 10`;
    const treatment = birdPredicatePrompt(question, context, `  ${block}  `);
    const baselineContent = baseline[0]?.content as string;
    const treatmentContent = treatment[0]?.content as string;
    const schemaText = baselineContent.split('\n\n')[1] as string;
    expect(treatmentContent).toBe(baselineContent.replace(`\n\n${schemaText}\n\n`, `\n\n${schemaText}\n\n${block}\n\n`));
    expect(treatmentContent.indexOf(block)).toBeLessThan(treatmentContent.indexOf('Question:'));
    expect(treatmentContent.indexOf(block)).toBeGreaterThan(treatmentContent.indexOf(schemaText));
  });

  it('maps a database context to the predicate schema', () => {
    expect(schemaOfContext(contextOf())).toEqual({
      tables: [
        {
          name: 'items',
          columns: [
            { name: 'id', type: 'number' },
            { name: 'name', type: 'string' },
            { name: 'score', type: 'number' },
            { name: 'tag_id', type: 'number' },
          ],
        },
        { name: 'tags', columns: [{ name: 'id', type: 'number' }, { name: 'label', type: 'string' }] },
      ],
    });
  });
});

describe('runPredicateArm with a scripted provider', () => {
  it('runs both arms, grounds the block, judges EX and reports the not-supported verdict on a small slice', async () => {
    const { registration } = fixture();
    const provider = armProvider();
    const lines: string[] = [];
    const report = await runPredicateArm({
      stage: 'slice',
      provider,
      registration,
      questions: PARSED_QUESTIONS,
      contexts: [contextOf()],
      execute: stubExecute,
      lookup: (_db, table, column, literal) => stubLookup(table, column, literal),
      gate: stageGate(registration, 'slice', 0),
      concurrency: 1,
      now: () => '2026-12-30T02:03:04.000Z',
    });
    expect(report.generatedAt).toBe('2026-12-30T02:03:04.000Z');
    expect(report.mechanism).toBe(MECHANISM_ID);
    expect(report.protocol).toMatchObject({
      temperature: 0,
      callsPerQuestion: 1,
      blockMaxChars: 600,
      blockTokensPerQuestion: 150,
      sliceMinDeltaPp: 5,
      fullMinDeltaPp: 1,
      alpha: 0.05,
      minDiscordantNetWins: 6,
    });
    expect(report.slice).toEqual({
      digest: FIXTURE_SLICE_DIGEST,
      corpusDigest: FIXTURE_CORPUS_DIGEST,
      sliceN: 3,
      fullDevN: 3,
      questionIds: FIXTURE_SLICE_IDS,
    });
    expect(report.metrics).toMatchObject({
      questions: 3,
      judged: 2,
      unjudgeable: 1,
      baselinePassed: 0,
      treatmentPassed: 2,
      baselineExPct: 0,
      treatmentExPct: 100,
      deltaPp: 100,
      onlyBaseline: 0,
      onlyTreatment: 2,
      bothCorrect: 0,
      bothWrong: 0,
      netWins: 2,
      p: mcnemarExact(2, 0),
      blocks: 2,
      emptyBlocks: 0,
    });
    expect(report.unjudgeable).toEqual([1003]);
    expect(report.verdict).toBe('not-supported');
    expect(report.reasons).toEqual([`exact McNemar p=${String(mcnemarExact(2, 0))} is not below 0.05`]);
    expect(report.cases).toHaveLength(2);
    const first = report.cases[0];
    expect(first?.id).toBe(1001);
    expect(first?.block).toBe(`${PREDICATE_BLOCK_LEAD}\n- items.score (numeric) > 10\n- items.name = 'Apple'`);
    expect(first?.blockChars).toBe((first?.block as string).length);
    expect(first?.a).toEqual({ sql: BASE_ONE, ok: false, reason: 'values' });
    expect(first?.b).toEqual({ sql: GOLD_ONE, ok: true, reason: 'match' });
    expect(report.cases[1]?.block).toBe(`${PREDICATE_BLOCK_LEAD}\n- items.tag_id (numeric) IS NULL\n- items.name = 'Banana'`);

    expect(provider.requests).toHaveLength(4);
    for (const request of provider.requests) {
      expect(request.temperature).toBe(0);
      expect(request.purpose).toBe('generate');
    }
    const firstA = userContent(provider.requests[0] as LlmRequest);
    const firstB = userContent(provider.requests[1] as LlmRequest);
    expect(firstA).not.toContain(PREDICATE_BLOCK_LEAD);
    expect(firstB).toContain(PREDICATE_BLOCK_LEAD);
    expect(firstB).toContain(first?.block as string);
    expect(firstB.length).toBeGreaterThan(firstA.length);

    const tokens = { promptTokens: 200, completionTokens: 10, cachedPromptTokens: 40 };
    expect(report.tokens).toEqual({ baseline: tokens, treatment: tokens });
    const oneArmCny = billOf('deepseek-chat', tokens) as number;
    expect(report.cost.baselineCny).toBeCloseTo(oneArmCny, 4);
    expect(report.cost.treatmentCny).toBeCloseTo(oneArmCny, 4);
    expect(report.cost.totalCny).toBeCloseTo(oneArmCny * 2, 4);
    expect(report.cost.spentCny).toBe(0);
    expect(report.cost.cumulativeCny).toBeCloseTo(oneArmCny * 2, 4);
    expect(lines).toEqual([]);
  });

  it('handles no-sql, sql-error, empty blocks, an empty slice result and an unpriced model', async () => {
    const { registration } = fixture();
    const emptyEvidence: BirdQuestion = { ...(PARSED_QUESTIONS[0] as BirdQuestion), evidence: '' };
    const noSql = echoProvider(() => 'I am not writing SQL', 'mystery-model');
    const report = await runPredicateArm({
      stage: 'slice',
      provider: noSql,
      registration,
      questions: [emptyEvidence],
      contexts: [contextOf()],
      execute: async () => ({ ok: true, rows: [['Apple']] }),
      lookup: stubDbLookup,
      gate: stageGate(registration, 'slice', 0),
    });
    expect(report.metrics.emptyBlocks).toBe(1);
    expect(report.metrics.blocks).toBe(0);
    expect(report.cases[0]?.a).toEqual({ sql: undefined, ok: false, reason: 'no-sql' });
    expect(report.cases[0]?.b).toEqual({ sql: undefined, ok: false, reason: 'no-sql' });
    expect(report.cost).toMatchObject({ baselineCny: null, treatmentCny: null, totalCny: null, cumulativeCny: null });
    expect(userContent(noSql.requests[0] as LlmRequest)).toBe(userContent(noSql.requests[1] as LlmRequest));

    const badSql = echoProvider(() => 'SELECT broken FROM nope', 'mystery-model');
    const bad = await runPredicateArm({
      stage: 'slice',
      provider: badSql,
      registration,
      questions: [emptyEvidence],
      contexts: [contextOf()],
      execute: async (_db: string, sql: string) =>
        sql === 'SELECT broken FROM nope' ? { ok: false } : { ok: true, rows: [['Apple']] },
      lookup: stubDbLookup,
      gate: stageGate(registration, 'slice', 0),
      concurrency: 1,
    });
    expect(bad.cases[0]?.a).toEqual({ sql: 'SELECT broken FROM nope', ok: false, reason: 'sql-error' });
    expect(bad.cases[0]?.b).toEqual({ sql: 'SELECT broken FROM nope', ok: false, reason: 'sql-error' });
    expect(bad.metrics.judged).toBe(1);
    expect(bad.cost.baselineCny).toBeNull();

    const noQuestions = await runPredicateArm({
      stage: 'slice',
      provider: noSql,
      registration,
      questions: [],
      contexts: [contextOf()],
      execute: stubExecute,
      lookup: stubDbLookup,
      gate: stageGate(registration, 'slice', 0),
    });
    expect(noQuestions.metrics).toMatchObject({ questions: 0, judged: 0, baselineExPct: 0, treatmentExPct: 0, deltaPp: 0, p: 1 });
    expect(['not-supported', 'supported']).toContain(noQuestions.verdict);

    await expect(
      runPredicateArm({
        stage: 'slice',
        provider: noSql,
        registration,
        questions: [emptyEvidence],
        contexts: [],
        execute: stubExecute,
        lookup: stubDbLookup,
        gate: stageGate(registration, 'slice', 0),
      }),
    ).rejects.toThrow(/no schema context for database alpha/);
  });

  it('records the error text of a failed execution and a column-count mismatch', async () => {
    const { registration } = fixture();
    const q1 = PARSED_QUESTIONS[0] as BirdQuestion;
    const failing = echoProvider(() => 'SELECT * FROM missing_table');
    const report = await runPredicateArm({
      stage: 'slice',
      provider: failing,
      registration,
      questions: [q1],
      contexts: [contextOf()],
      execute: stubExecute,
      lookup: stubDbLookup,
      gate: stageGate(registration, 'slice', 0),
      concurrency: 2,
    });
    expect(report.cases[0]?.a).toEqual({ sql: 'SELECT * FROM missing_table', ok: false, reason: 'sql-error', error: 'no such table: missing_table' });
    expect(report.metrics).toMatchObject({ judged: 1, baselinePassed: 0, treatmentPassed: 0, bothWrong: 1 });

    const mismatch = echoProvider(() => 'SELECT id, name FROM items');
    const counted = await runPredicateArm({
      stage: 'slice',
      provider: mismatch,
      registration,
      questions: [q1],
      contexts: [contextOf()],
      execute: async (db: string, sql: string) =>
        sql === 'SELECT id, name FROM items' ? { ok: true, rows: [['Apple', 'fruit']] } : stubExecute(db, sql),
      lookup: stubDbLookup,
      gate: stageGate(registration, 'slice', 0),
    });
    expect(counted.cases[0]?.a).toEqual({ sql: 'SELECT id, name FROM items', ok: false, reason: 'column-count' });
  });
});

function metricsOf(overrides: Partial<PredicateMetrics> = {}): PredicateMetrics {
  return {
    questions: 60,
    judged: 60,
    unjudgeable: 0,
    baselinePassed: 30,
    treatmentPassed: 36,
    baselineExPct: 50,
    treatmentExPct: 60,
    deltaPp: 10,
    onlyBaseline: 0,
    onlyTreatment: 6,
    bothCorrect: 30,
    bothWrong: 24,
    netWins: 6,
    p: mcnemarExact(6, 0),
    blocks: 60,
    emptyBlocks: 0,
    ...overrides,
  };
}

describe('decidePredicateVerdict', () => {
  it('applies the registered delta and exact McNemar bar per stage', () => {
    const { registration } = fixture();
    expect(decidePredicateVerdict('slice', metricsOf(), registration)).toEqual({ verdict: 'supported', reasons: [] });
    const low = decidePredicateVerdict('slice', metricsOf({ deltaPp: 4 }), registration);
    expect(low.verdict).toBe('not-supported');
    expect(low.reasons).toEqual(['delta 4pp is below +5pp']);
    const weak = decidePredicateVerdict('slice', metricsOf({ p: 0.06 }), registration);
    expect(weak.reasons).toEqual(['exact McNemar p=0.06 is not below 0.05']);
    const both = decidePredicateVerdict('slice', metricsOf({ deltaPp: 0, p: 1 }), registration);
    expect(both.reasons).toHaveLength(2);
    expect(decidePredicateVerdict('full-dev', metricsOf({ deltaPp: 1, p: 0.01 }), registration)).toEqual({
      verdict: 'supported',
      reasons: [],
    });
    const lowFull = decidePredicateVerdict('full-dev', metricsOf({ deltaPp: 0.9, p: 0.01 }), registration);
    expect(lowFull.reasons).toEqual(['delta 0.9pp is below +1pp']);
    const weakFull = decidePredicateVerdict('full-dev', metricsOf({ deltaPp: 2, p: 0.05 }), registration);
    expect(weakFull.reasons).toEqual(['exact McNemar p=0.05 is not below 0.05']);
  });
});

describe('main and runCli with a real SQLite oracle', () => {
  it('runs the slice end to end from CLI flags, writes the report and logs the summary', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const provider = armProvider();
    const lines: string[] = [];
    const code = await main(
      [
        '--stage',
        'slice',
        '--spent',
        '0',
        '--prearm',
        prearm,
        '--artifact',
        artifact,
        '--data-dir',
        dataDir,
        '--out',
        out,
        '--concurrency',
        '2',
      ],
      {
        provider,
        expectedDigests: FIXTURE_EXPECTED,
        log: (line) => lines.push(line),
        now: () => '2026-12-30T03:04:05.000Z',
      },
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as Record<string, any>;
    expect(report['stage']).toBe('slice');
    expect(report['generatedAt']).toBe('2026-12-30T03:04:05.000Z');
    expect(report['gate']).toMatchObject({ allowed: true, spentCny: 0 });
    expect(report['metrics']).toMatchObject({ judged: 2, baselinePassed: 0, treatmentPassed: 2, deltaPp: 100 });
    expect(report['verdict']).toBe('not-supported');
    expect(lines[0]).toContain('predicate arm: stage slice, 3 question(s), 1 database(s), deepseek-chat');
    expect(lines.some((line) => line.includes('baseline 0% (0/2), treatment 100% (2/2), delta 100pp'))).toBe(true);
    expect(lines.some((line) => line.includes('not supported: exact McNemar'))).toBe(true);
    expect(lines.some((line) => line.includes('wrote '))).toBe(true);
    expect(provider.requests).toHaveLength(4);
  });

  it('accepts dependency paths, an explicit oracle script, env data dir and the default clock', async () => {
    const { dir, prearm, artifact, dataDir } = fixture();
    const out = join(dir, 'deps-out.json');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await main(['--stage', 'slice', '--spent', '0'], {
      provider: armProvider(),
      prearm,
      artifact,
      dataDir,
      out,
      expectedDigests: FIXTURE_EXPECTED,
      oracleScript: join(ROOT, 'eval/bird/oracle.py'),
      env: {},
    });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))['generatedAt']).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(log).toHaveBeenCalled();

    const envOut = join(dir, 'env-out.json');
    const envCode = await main(['--stage', 'slice', '--spent', '0', '--prearm', prearm, '--artifact', artifact, '--out', envOut], {
      provider: armProvider(),
      expectedDigests: FIXTURE_EXPECTED,
      env: { BIRD_DATA_DIR: dataDir },
      log: () => undefined,
    });
    expect(envCode).toBe(0);
    expect(JSON.parse(readFileSync(envOut, 'utf8'))['metrics']).toMatchObject({ judged: 2 });

    expect(resolveDataDir(undefined, undefined, undefined)).toBe(join(ROOT, DEFAULT_DATA_DIR));
    expect(resolveDataDir(undefined, undefined, dataDir)).toBe(dataDir);
    expect(resolveDataDir(undefined, join(dir, 'from-flag'), join(dir, 'from-env'))).toBe(join(dir, 'from-flag'));
    expect(resolveDataDir(join(dir, 'from-deps'), join(dir, 'from-flag'), join(dir, 'from-env'))).toBe(join(dir, 'from-deps'));
    expect(resolveDataDir(undefined, undefined, 'eval/relative')).toBe(join(ROOT, 'eval/relative'));

    const missingDir = join(dir, 'absent-bird-cache');
    await expect(
      main(['--stage', 'slice', '--spent', '0', '--prearm', prearm, '--artifact', artifact, '--out', envOut], {
        provider: armProvider(),
        expectedDigests: FIXTURE_EXPECTED,
        env: { BIRD_DATA_DIR: missingDir },
        log: () => undefined,
      }),
    ).rejects.toThrow(new RegExp(`missing .*${missingDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/dev\\.json`));
  });

  it('runs full-dev only with --slice-cleared and refuses both gates before any call', async () => {
    const { dir, prearm, artifact, dataDir, out } = fixture();
    const lines: string[] = [];
    const refused = await main(
      ['--stage', 'full-dev', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out],
      { provider: armProvider(), expectedDigests: FIXTURE_EXPECTED, log: (line) => lines.push(line) },
    );
    expect(refused).toBe(4);
    expect(lines[0]).toMatch(/REFUSED: stage full-dev requires --slice-cleared/);

    const overCap = await main(
      ['--stage', 'full-dev', '--slice-cleared', '--spent', '100', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out],
      { provider: armProvider(), expectedDigests: FIXTURE_EXPECTED, log: (line) => lines.push(line) },
    );
    expect(overCap).toBe(4);
    expect(lines.at(-1)).toMatch(/REFUSED: full-dev stage spent 100 \+ safety projection/);

    const cleared = await main(
      ['--stage', 'full-dev', '--slice-cleared', '--spent', '0', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out],
      { provider: armProvider(), expectedDigests: FIXTURE_EXPECTED, log: (line) => lines.push(line) },
    );
    expect(cleared).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as Record<string, any>;
    expect(report['stage']).toBe('full-dev');
    expect(report['gate']).toMatchObject({ allowed: true, questions: 3 });
    expect(dir).toContain('predicate-arm-');
  });

  it('refuses a registration, artifact or data directory whose digests disagree', async () => {
    const { dir, prearm, artifact, dataDir, out } = fixture();
    const wrongDigestPrearm = writeRegistration(workspace(), fixtureRegistrationRaw());
    const raw = readJson(wrongDigestPrearm);
    raw.ceiling.sliceDigest = '3'.repeat(16);
    writeFileSync(wrongDigestPrearm, JSON.stringify(raw));
    await expect(
      main(['--stage', 'slice', '--prearm', wrongDigestPrearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        provider: armProvider(),
        expectedDigests: FIXTURE_EXPECTED,
        log: () => undefined,
      }),
    ).rejects.toThrow(/ceiling\.sliceDigest is 3333333333333333/);

    const otherDigest = writeRegistration(workspace(), fixtureRegistrationRaw());
    const otherRaw = readJson(otherDigest);
    otherRaw.ceiling.sliceDigest = '4'.repeat(16);
    writeFileSync(otherDigest, JSON.stringify(otherRaw));
    const mismatchArtifact = writeArtifact(workspace());
    await expect(
      main(['--stage', 'slice', '--prearm', otherDigest, '--artifact', mismatchArtifact, '--data-dir', dataDir, '--out', out], {
        provider: armProvider(),
        expectedDigests: { sliceDigest: '4'.repeat(16), corpusDigest: FIXTURE_CORPUS_DIGEST },
        log: () => undefined,
      }),
    ).rejects.toThrow(/frozen slice artifact digest .* disagrees with the pre-registration/);

    const changedDev = join(dir, 'other-data');
    mkdirSync(changedDev, { recursive: true });
    writeFileSync(join(changedDev, 'dev.json'), JSON.stringify(QUESTIONS_RAW));
    writeFileSync(join(changedDev, 'dev_tables.json'), JSON.stringify(TABLES_RAW));
    rmSync(join(changedDev, 'dev_tables.json'));
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', changedDev, '--out', out], {
        provider: armProvider(),
        expectedDigests: FIXTURE_EXPECTED,
        log: () => undefined,
      }),
    ).rejects.toThrow(/missing .*other-data\/dev_tables\.json/);

    const noQuestions = join(dir, 'no-questions');
    mkdirSync(noQuestions, { recursive: true });
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', noQuestions, '--out', out], {
        provider: armProvider(),
        expectedDigests: FIXTURE_EXPECTED,
        log: () => undefined,
      }),
    ).rejects.toThrow(/missing .*no-questions\/dev\.json/);

    const altered = join(dir, 'altered');
    mkdirSync(altered, { recursive: true });
    writeFileSync(join(altered, 'dev.json'), JSON.stringify(QUESTIONS_RAW.map((q, i) => (i === 0 ? { ...q, question: 'Changed?' } : q))));
    writeFileSync(join(altered, 'dev_tables.json'), JSON.stringify(TABLES_RAW));
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', altered, '--out', out], {
        provider: armProvider(),
        expectedDigests: FIXTURE_EXPECTED,
        log: () => undefined,
      }),
    ).rejects.toThrow(/dev corpus digest .* does not match the frozen/);
  });

  it('falls back to the environment provider and refuses when no key exists or key is blank', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        expectedDigests: FIXTURE_EXPECTED,
        env: {},
        log: () => undefined,
      }),
    ).rejects.toThrow(/predicate arm: no key/);
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        expectedDigests: FIXTURE_EXPECTED,
        env: { LLM_API_KEY: '' },
        log: () => undefined,
      }),
    ).rejects.toThrow(/predicate arm: no key/);
  });

  it('runs from the CLI wrapper, returns 0 on success, 1 on error and resolves a relative prearm path', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const original = process.argv;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.argv = ['node', 'eval/bird/predicate-arm.ts', '--stage', 'slice'];
      const code = await runCli({
        provider: armProvider(),
        prearm,
        artifact,
        dataDir,
        out,
        expectedDigests: FIXTURE_EXPECTED,
        env: {},
        log: () => undefined,
      });
      expect(code).toBe(0);
      process.argv = ['node', 'eval/bird/predicate-arm.ts', '--bogus'];
      const failed = await runCli({ provider: armProvider(), env: {}, log: () => undefined });
      expect(failed).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('predicate arm: unrecognized argument: --bogus'));
      process.argv = ['node', 'eval/bird/predicate-arm.ts', '--stage', 'slice', '--prearm', 'missing-relative-prearm.json'];
      const relative = await runCli({ env: {}, log: () => undefined });
      expect(relative).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(`missing pre-registration at ${join(ROOT, 'missing-relative-prearm.json')}`));
    } finally {
      process.argv = original;
    }
  });

});

describe('dispatched slice outcome', () => {
  it('pins the round-468 slice result, its arithmetic, flips and the closed full-dev gate', () => {
    const outcome = JSON.parse(readFileSync(join(ROOT, 'eval/baseline/predicate-outcome.json'), 'utf8')) as {
      status: string;
      fullDev: { dispatched: boolean; reason: string };
      dispatch: { runId: number; stage: string; commit: string; artifactSha256: string; model: string };
      metrics: PredicateMetrics;
      cost: { baselineCny: number; treatmentCny: number; totalCny: number; cumulativeCny: number };
      verdict: string;
      flips: { id: number; blockChars: number; a: { ok: boolean }; b: { ok: boolean } }[];
      observations: Record<string, number | string>;
    };
    expect(outcome.status).toBe('closed-negative-slice');
    expect(outcome.dispatch).toMatchObject({ runId: 52745522930, stage: 'slice', model: 'deepseek-chat' });
    expect(outcome.dispatch.commit).toHaveLength(40);
    expect(outcome.dispatch.artifactSha256).toHaveLength(64);
    const m = outcome.metrics;
    expect(m).toMatchObject({
      questions: 60,
      judged: 60,
      unjudgeable: 0,
      baselinePassed: 39,
      treatmentPassed: 40,
      baselineExPct: 65,
      treatmentExPct: 66.67,
      deltaPp: 1.67,
      onlyBaseline: 2,
      onlyTreatment: 3,
      bothCorrect: 37,
      bothWrong: 18,
      netWins: 1,
      p: 1,
      blocks: 35,
      emptyBlocks: 25,
    });
    expect(m.baselinePassed).toBe(m.bothCorrect + m.onlyBaseline);
    expect(m.treatmentPassed).toBe(m.bothCorrect + m.onlyTreatment);
    expect(m.judged).toBe(m.onlyBaseline + m.onlyTreatment + m.bothCorrect + m.bothWrong);
    expect(outcome.verdict).toBe('not-supported');
    expect(outcome.cost.totalCny).toBe(0.102);
    expect(outcome.cost.cumulativeCny).toBe(0.102);
    expect(outcome.cost.totalCny).toBeCloseTo(outcome.cost.baselineCny + outcome.cost.treatmentCny, 4);
    expect(outcome.flips.map((flip) => flip.id)).toEqual([474, 906, 999, 1001, 1040]);
    expect(outcome.flips.filter((flip) => flip.blockChars === 0)).toHaveLength(3);
    expect(outcome.observations).toMatchObject({
      emptyBlockFlips: 3,
      emptyBlockWins: 2,
      emptyBlockLosses: 1,
      nonEmptyBlockFlips: 2,
      nonEmptyBlockWins: 1,
      nonEmptyBlockLosses: 1,
    });
    expect(String(outcome.observations['evidenceConflict'])).toContain('baseSetSize < 10');
    expect(outcome.fullDev.dispatched).toBe(false);
    expect(outcome.fullDev.reason).toContain('+5.0pp');
  });
});
