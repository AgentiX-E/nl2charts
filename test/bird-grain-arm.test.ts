/**
 * The round-478 pre-registered semantic-grain arm, exercised without a model call.
 *
 * A scripted provider, stub SQLite query ports and, for the end-to-end paths, the real SQLite
 * oracle drive the protocol the round-478 registration fixed: the committed registration and
 * frozen artifact agree on both digests, the slice and full-dev stages are gated by the
 * registered caps and `--slice-cleared`, the deterministic grain block is the only prompt
 * difference between the paired arms, EX is judged with the official set comparison, and exact
 * McNemar applies the registered bar.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import type { SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import {
  DEFAULT_ARTIFACT,
  DEFAULT_DATA_DIR,
  DEFAULT_OUT,
  DEFAULT_PREARM,
  GRAIN_HEADER,
  MAX_GRAIN_CANDIDATES,
  MAX_NULLABLE,
  MECHANISM_ID,
  STAGES,
  buildGrainBlock,
  compositeCandidates,
  decideGrainVerdict,
  errorMessage,
  escapeIdent,
  grainForTable,
  grainGate,
  grainProviderFromEnv,
  idLike,
  loadGrainRegistration,
  main,
  parseArgs,
  pickSingleGrain,
  renderGrainTable,
  resolveDataDir,
  runCli,
  runGrainArm,
  statsSql,
} from '../eval/bird/grain-arm.js';
import type {
  GrainBlock,
  GrainMetrics,
  GrainQuery,
  GrainRegistration,
  GrainTable,
} from '../eval/bird/grain-arm.js';
import {
  FROZEN_CORPUS_DIGEST,
  FROZEN_SLICE_DIGEST,
  parseQuestions,
  parseTables,
} from '../eval/bird/slice-freeze.js';
import { questionDigest } from '../eval/bird/data.js';
import type { BirdQuestion, BirdTable } from '../eval/bird/data.js';
import {
  birdGrainPrompt,
  birdSchemaPrompt,
  modelFromBirdTable,
  selectSlice,
  sliceDigest,
} from '../eval/semantic-bird.js';
import type { BirdDatabaseContext } from '../eval/semantic-bird.js';
import type { OracleResult } from '../eval/bird/oracle.js';
import { ROOT } from '../eval/run.js';

const QUESTIONS_RAW = [
  ...Array.from({ length: 8 }, (_, index) => ({
    question_id: 1001 + index,
    db_id: 'alpha',
    question: `Which names score above ten in case ${String(index + 1)}?`,
    evidence: '',
    SQL: 'SELECT name FROM items WHERE score > 10',
    difficulty: 'simple',
  })),
  {
    question_id: 1009,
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

const GOLD = 'SELECT name FROM items WHERE score > 10';
const BASE_WRONG = 'SELECT name FROM items WHERE score > 1000';
const NO_ANSWER = 'NO ANSWER';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'grain-arm-'));
  dirs.push(dir);
  return dir;
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
}

function committedRaw(): Record<string, any> {
  return readJson(join(ROOT, DEFAULT_PREARM));
}

function fixtureRegistrationRaw(): Record<string, any> {
  const raw = committedRaw();
  raw.sliceDigest = FIXTURE_SLICE_DIGEST;
  raw.corpusDigest = FIXTURE_CORPUS_DIGEST;
  raw.sliceN = FIXTURE_SLICE_IDS.length;
  raw.fullDevN = QUESTIONS_RAW.length;
  return raw;
}

function writeRegistration(dir: string, raw: Record<string, any> = fixtureRegistrationRaw()): string {
  const path = join(dir, 'prearm.json');
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
  return path;
}

function artifactRaw(mutate?: (raw: Record<string, any>) => void): Record<string, any> {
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
      schema: { passed: 8, total: FIXTURE_SLICE.length, failures: [{ id: 1009, passed: false, sql: 'SELECT 1' }] },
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
      questionIds: [...FIXTURE_SLICE_IDS],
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

function writeData(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'dev.json'), `${JSON.stringify(QUESTIONS_RAW)}\n`);
  writeFileSync(join(dataDir, 'dev_tables.json'), `${JSON.stringify(TABLES_RAW)}\n`);
  sqliteFixture(dataDir);
}

interface FixturePaths {
  readonly dir: string;
  readonly prearm: string;
  readonly artifact: string;
  readonly dataDir: string;
  readonly out: string;
  readonly registration: GrainRegistration;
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
    out: join(dir, 'out', 'grain-arm.json'),
    registration: loadGrainRegistration(prearm, FIXTURE_EXPECTED),
  };
}

function contextOf(): BirdDatabaseContext {
  const table = PARSED_TABLES.get('alpha') as BirdTable;
  return { db: 'alpha', model: modelFromBirdTable('alpha', table), notes: new Map() };
}

function okResult(rows: readonly (readonly unknown[])[] = []): OracleResult {
  return { ok: true, columns: [], rows, ms: 0 };
}

function failResult(error?: string): OracleResult {
  return { ok: false, columns: [], rows: [], ms: 0, ...(error === undefined ? {} : { error }) };
}

function queryFrom(handler: (sql: string) => OracleResult): GrainQuery {
  return (sql) => Promise.resolve(handler(sql));
}

function scriptedProvider(
  handler: (content: string) => string,
  model = 'deepseek-chat',
  usage: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number } | null = {
    promptTokens: 100,
    completionTokens: 5,
    cachedPromptTokens: 20,
  },
): LlmProvider & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  return {
    id: 'scripted',
    model,
    requests,
    complete: async (request: LlmRequest) => {
      requests.push(request);
      const content = request.messages
        .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
        .join('\n');
      return {
        text: handler(content),
        model,
        ...(usage === null ? {} : { usage }),
      };
    },
  };
}

function question(id: number, text: string, sql: string, db = 'alpha'): BirdQuestion {
  return {
    question_id: id,
    db_id: db,
    question: text,
    evidence: '',
    SQL: sql,
    difficulty: 'simple',
  };
}

const ITEMS_STATS = okResult([[3, 0, 3, 0, 3, 0, 3, 2, 1]]);
const TAGS_STATS = okResult([[1, 0, 1, 0, 1]]);

function fixtureRun(): (db: string, sql: string) => Promise<OracleResult> {
  return (db, sql) => {
    if (sql.startsWith('SELECT COUNT(*)') && sql.includes('"items"')) return Promise.resolve(ITEMS_STATS);
    if (sql.startsWith('SELECT COUNT(*)') && sql.includes('"tags"')) return Promise.resolve(TAGS_STATS);
    if (sql === GOLD) return Promise.resolve(okResult([['Apple'], ['Apricot']]));
    if (sql === BASE_WRONG) return Promise.resolve(okResult([]));
    return Promise.resolve(failResult(`unexpected sql on ${db}: ${sql}`));
  };
}

function fixtureProvider(): ReturnType<typeof scriptedProvider> {
  return scriptedProvider((content) => (content.includes(GRAIN_HEADER) ? GOLD : BASE_WRONG));
}

function unsupportedProvider(): ReturnType<typeof scriptedProvider> {
  return scriptedProvider(() => BASE_WRONG);
}

function metricsOf(overrides: Partial<GrainMetrics> = {}): GrainMetrics {
  return {
    questions: 60,
    judged: 60,
    unjudgeable: 0,
    baselinePassed: 39,
    treatmentPassed: 45,
    baselineExPct: 65,
    treatmentExPct: 75,
    deltaPp: 10,
    onlyBaseline: 0,
    onlyTreatment: 6,
    bothCorrect: 39,
    bothWrong: 15,
    netWins: 6,
    p: 0.01,
    blocks: 60,
    avgBlockChars: 600,
    ...overrides,
  };
}

describe('committed registration and frozen artifact', () => {
  it('loads the committed semantic-grain pre-registration with the registered bars and caps', () => {
    const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));
    expect(registration).toEqual({
      mechanism: 'semantic-grain-card',
      arm: 'macsql-prompt+grain-card',
      baselineArm: 'macsql-prompt',
      callsPerQuestion: 1,
      blockMaxChars: 1200,
      blockTokensPerQuestion: 300,
      sliceDigest: FROZEN_SLICE_DIGEST,
      corpusDigest: FROZEN_CORPUS_DIGEST,
      sliceN: 60,
      sliceMinDeltaPp: 5,
      alpha: 0.05,
      minDiscordantNetWins: 6,
      fullDevN: 1534,
      fullMinDeltaPp: 1,
      fullAlpha: 0.05,
      fullNetWins: 16,
      pairedSliceCny: 0.1314,
      pairedSliceSafetyCny: 0.1971,
      sliceCapCny: 1,
      pairedFullDevCny: 3.3588,
      pairedFullDevSafetyCny: 5.0382,
      fullCapCny: 10,
      safetyMultiple: 1.5,
    });
    expect(MECHANISM_ID).toBe('semantic-grain-card');
    expect(STAGES).toEqual(['slice', 'full-dev']);
  });

  it('pins the committed frozen slice artifact to the registered digests and sixty questions', () => {
    const artifact = readJson(join(ROOT, DEFAULT_ARTIFACT));
    expect(artifact.slice.digest).toBe(FROZEN_SLICE_DIGEST);
    expect(artifact.slice.corpusDigest).toBe(FROZEN_CORPUS_DIGEST);
    expect(artifact.slice.questionIds).toHaveLength(60);
    expect(artifact.questions).toHaveLength(60);
  });

  it('refuses every malformed registration with the field named', () => {
    const dir = workspace();
    const missing = join(dir, 'missing.json');
    expect(() => loadGrainRegistration(missing)).toThrow(/missing semantic-grain registration/);

    const writeRaw = (raw: unknown): string => {
      const path = join(dir, `raw-${String(Math.random()).slice(2)}.json`);
      writeFileSync(path, `${JSON.stringify(raw)}\n`);
      return path;
    };

    expect(() => loadGrainRegistration(writeRaw([]), FIXTURE_EXPECTED)).toThrow(/must be an object/);
    expect(() => loadGrainRegistration(writeRaw(null), FIXTURE_EXPECTED)).toThrow(/must be an object/);

    const expected = (mutate: (raw: Record<string, any>) => void, pattern: RegExp): void => {
      const raw = fixtureRegistrationRaw();
      mutate(raw);
      expect(() => loadGrainRegistration(writeRaw(raw), FIXTURE_EXPECTED)).toThrow(pattern);
    };

    expected((raw) => { raw.mechanism = 'other'; }, /registration mechanism 'other' is not 'semantic-grain-card'/);
    expected((raw) => { delete raw.mechanism; }, /mechanism must be a non-empty string/);
    expected((raw) => { raw.sliceDigest = 'x'; }, /registration sliceDigest x disagrees with the frozen slice/);
    expected((raw) => { raw.corpusDigest = 'x'; }, /registration corpusDigest x disagrees with the frozen corpus/);
    expected((raw) => { raw.arm = ''; }, /arm must be a non-empty string/);
    expected((raw) => { raw.baselineArm = 5; }, /baselineArm must be a non-empty string/);
    expected((raw) => { raw.callsPerQuestion = 0; }, /callsPerQuestion must be a positive integer/);
    expected((raw) => { raw.callsPerQuestion = 1.5; }, /callsPerQuestion must be a positive integer/);
    expected((raw) => { raw.blockMaxChars = 0; }, /blockMaxChars must be a positive integer/);
    expected((raw) => { raw.blockTokensPerQuestion = 0; }, /blockTokensPerQuestion must be a positive integer/);
    expected((raw) => { raw.sliceN = 0; }, /sliceN must be a positive integer/);
    expected((raw) => { raw.sliceMinDeltaPp = 0; }, /sliceMinDeltaPp must be a positive number/);
    expected((raw) => { raw.alpha = 0; }, /alpha must be between 0 and 1/);
    expected((raw) => { raw.alpha = 1; }, /alpha must be between 0 and 1/);
    expected((raw) => { raw.minDiscordantNetWins = 0; }, /minDiscordantNetWins must be a positive integer/);
    expected((raw) => { raw.fullDevN = 0; }, /fullDevN must be a positive integer/);
    expected((raw) => { raw.fullMinDeltaPp = 0; }, /fullMinDeltaPp must be a positive number/);
    expected((raw) => { raw.fullAlpha = 1; }, /fullAlpha must be between 0 and 1/);
    expected((raw) => { raw.fullNetWins = 0; }, /fullNetWins must be a positive integer/);
    expected((raw) => { raw.pairedSliceCny = 'x'; }, /pairedSliceCny must be a finite number/);
    expected((raw) => { raw.pairedSliceCny = 0; }, /pairedSliceCny must be a positive number/);
    expected((raw) => { raw.pairedSliceSafetyCny = 0; }, /pairedSliceSafetyCny must be a positive number/);
    expected((raw) => { raw.sliceCapCny = 0; }, /sliceCapCny must be a positive number/);
    expected((raw) => { raw.pairedFullDevCny = 0; }, /pairedFullDevCny must be a positive number/);
    expected((raw) => { raw.pairedFullDevSafetyCny = 0; }, /pairedFullDevSafetyCny must be a positive number/);
    expected((raw) => { raw.fullCapCny = 0; }, /fullCapCny must be a positive number/);
    expected((raw) => { raw.safetyMultiple = 0; }, /safetyMultiple must be a positive number/);
  });
});

describe('stage gate', () => {
  it('allows or refuses each stage with the registered safety projection and cap', () => {
    const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));
    expect(grainGate(registration, 'slice', 0)).toEqual({
      stage: 'slice',
      questions: 60,
      projectedCny: 0.1314,
      safetyProjectedCny: 0.1971,
      capCny: 1,
      spentCny: 0,
      allowed: true,
    });
    expect(grainGate(registration, 'slice', 0.8029).allowed).toBe(true);
    const refusedSlice = grainGate(registration, 'slice', 0.803);
    expect(refusedSlice.allowed).toBe(false);
    expect(refusedSlice.reason).toContain('exceeds the ¥1.00 cap');

    expect(grainGate(registration, 'full-dev', 0)).toEqual({
      stage: 'full-dev',
      questions: 1534,
      projectedCny: 3.3588,
      safetyProjectedCny: 5.0382,
      capCny: 10,
      spentCny: 0,
      allowed: true,
    });
    expect(grainGate(registration, 'full-dev', 4.9618).allowed).toBe(true);
    const refusedFull = grainGate(registration, 'full-dev', 4.9619);
    expect(refusedFull.allowed).toBe(false);
    expect(refusedFull.reason).toContain('¥10.00 cap');

    expect(grainGate(registration, 'slice', -1).allowed).toBe(false);
    expect(grainGate(registration, 'slice', Number.NaN).allowed).toBe(false);
  });
});

describe('grain derivation helpers', () => {
  it('quotes SQLite identifiers and renders the one-scan stats statement', () => {
    expect(escapeIdent('name')).toBe('"name"');
    expect(escapeIdent('we"ird')).toBe('"we""ird"');
    expect(statsSql('items', ['id', 'name'])).toBe(
      'SELECT COUNT(*), SUM(CASE WHEN "id" IS NULL THEN 1 ELSE 0 END), COUNT(DISTINCT "id"), '
        + 'SUM(CASE WHEN "name" IS NULL THEN 1 ELSE 0 END), COUNT(DISTINCT "name") FROM "items"',
    );
  });

  it('classifies identifier-shaped columns and picks composite candidates in schema order', () => {
    for (const column of ['id', 'uuid', 'code', 'raceId', 'player_api_id', 'A_id']) expect(idLike(column)).toBe(true);
    for (const column of ['name', 'identifier', 'ids', 'Id', 'codex', 'lap']) expect(idLike(column)).toBe(false);

    expect(compositeCandidates(['name', 'raceId', 'driverId', 'lap', 'stop', 'number', 'code', 'uuid', 'format', 'part', 'seq', 'sequence'], [])).toEqual([
      'raceId',
      'driverId',
      'lap',
      'stop',
      'number',
      'code',
    ]);
    expect(compositeCandidates(['a', 'b'], ['b', 'b'])).toEqual(['b']);
    expect(compositeCandidates(['x'], [])).toEqual([]);
    expect(MAX_GRAIN_CANDIDATES).toBe(6);
  });

  it('picks the single unique grain, preferring identifier-shaped columns', () => {
    expect(pickSingleGrain(['id', 'name'], new Map([['id', 3], ['name', 3]]), 0)).toBeUndefined();
    expect(pickSingleGrain(['id', 'name'], new Map([['id', 2], ['name', 2]]), 3)).toBeUndefined();
    expect(pickSingleGrain(['name', 'id'], new Map([['name', 3], ['id', 3]]), 3)).toBe('id');
    expect(pickSingleGrain(['name', 'label'], new Map([['name', 3], ['label', 3]]), 3)).toBe('name');
    expect(pickSingleGrain(['name', 'label'], new Map([['name', 3], ['label', 2]]), 3)).toBe('name');
  });

  it('renders one line per table with the bounded nullable list', () => {
    const base: GrainTable = { table: 'items', rows: 3, grain: ['id'], nullable: ['tag_id'] };
    expect(renderGrainTable(base)).toBe('- items: 3 rows; grain: id; nullable: tag_id');
    expect(renderGrainTable({ table: 'empty', rows: 0, grain: [], nullable: [] })).toBe('- empty: 0 rows; grain: none; nullable: none');
    expect(renderGrainTable({ table: 'laps', rows: 10, grain: ['raceId', 'driverId', 'lap'], nullable: [] })).toBe(
      '- laps: 10 rows; grain: (raceId, driverId, lap); nullable: none',
    );
    const nullable = Array.from({ length: MAX_NULLABLE + 2 }, (_, index) => `c${String(index)}`);
    expect(renderGrainTable({ table: 'wide', rows: 1, grain: ['id'], nullable })).toBe(
      `- wide: 1 rows; grain: id; nullable: ${nullable.slice(0, MAX_NULLABLE).join(', ')} (+2 more)`,
    );
  });

  it('reads the grain, row count and nullable columns of a table from the database', async () => {
    const single = await grainForTable(
      'items',
      ['id', 'name', 'tag_id'],
      [],
      queryFrom(() => okResult([[3, 0, 3, 1, 3, 2, 2]])),
    );
    expect(single).toEqual({ table: 'items', rows: 3, grain: ['id'], nullable: ['name', 'tag_id'] });

    const firstNonId = await grainForTable(
      'labels',
      ['name', 'label'],
      [],
      queryFrom(() => okResult([[3, 0, 3, 0, 3]])),
    );
    expect(firstNonId.grain).toEqual(['name']);

    const empty = await grainForTable('empty', ['id'], [], queryFrom(() => okResult([[0, 0, 0]])));
    expect(empty).toEqual({ table: 'empty', rows: 0, grain: [], nullable: [] });

    const missingRow = await grainForTable('shorter', ['id', 'name'], [], queryFrom(() => okResult([])));
    expect(missingRow).toEqual({ table: 'shorter', rows: 0, grain: [], nullable: [] });

    const shortRow = await grainForTable('short', ['id', 'name'], [], queryFrom(() => okResult([[2, 0, 2]])));
    expect(shortRow).toEqual({ table: 'short', rows: 2, grain: ['id'], nullable: [] });
  });

  it('refuses a failed stats scan and a failed composite probe', async () => {
    await expect(
      grainForTable('items', ['id'], [], queryFrom(() => failResult('boom'))),
    ).rejects.toThrow(/grain query failed on items: boom/);
    await expect(
      grainForTable('items', ['id'], [], queryFrom(() => failResult())),
    ).rejects.toThrow(/grain query failed on items: unknown error/);
  });

  it('probes two- then three-column composite grains and reports none when nothing is unique', async () => {
    const probes: string[] = [];
    const pairHandler = (sql: string): OracleResult => {
      probes.push(sql);
      if (!sql.startsWith('SELECT COUNT(*) FROM (SELECT DISTINCT')) return okResult([[4, 0, 2, 0, 2, 0, 2]]);
      if (sql.includes('DISTINCT "raceId", "driverId"')) return okResult([[2]]);
      if (sql.includes('DISTINCT "raceId", "lap"')) return okResult([[4]]);
      return okResult([[1]]);
    };
    const pair = await grainForTable('laps', ['raceId', 'driverId', 'lap'], [], queryFrom(pairHandler));
    expect(pair).toEqual({ table: 'laps', rows: 4, grain: ['raceId', 'lap'], nullable: [] });
    expect(probes.some((sql) => sql.includes('DISTINCT "driverId", "lap"'))).toBe(false);

    const tripleQueries: string[] = [];
    const triple = await grainForTable(
      'laps',
      ['raceId', 'driverId', 'lap'],
      [],
      queryFrom((sql) => {
        tripleQueries.push(sql);
        if (!sql.startsWith('SELECT COUNT(*) FROM (SELECT DISTINCT')) return okResult([[4, 0, 2, 0, 2, 0, 2]]);
        if (sql.includes('"raceId", "driverId", "lap"')) return okResult([[4]]);
        return okResult([[3]]);
      }),
    );
    expect(triple.grain).toEqual(['raceId', 'driverId', 'lap']);
    expect(tripleQueries.filter((sql) => sql.startsWith('SELECT COUNT(*) FROM (SELECT DISTINCT'))).toHaveLength(4);

    const none = await grainForTable(
      'laps',
      ['raceId', 'driverId', 'lap'],
      [],
      queryFrom((sql) => (sql.startsWith('SELECT COUNT(*) FROM (SELECT DISTINCT') ? okResult([[3]]) : okResult([[4, 0, 2, 0, 2, 0, 2]]))),
    );
    expect(none.grain).toEqual([]);

    const emptyCount = await grainForTable(
      'laps',
      ['raceId', 'driverId', 'lap'],
      [],
      queryFrom((sql) => (sql.startsWith('SELECT COUNT(*) FROM (SELECT DISTINCT') ? okResult([]) : okResult([[4, 0, 2, 0, 2, 0, 2]]))),
    );
    expect(emptyCount.grain).toEqual([]);

    const noCandidates = await grainForTable(
      'laps',
      ['a', 'b'],
      [],
      queryFrom(() => okResult([[2, 1, 1, 1, 1]])),
    );
    expect(noCandidates.grain).toEqual([]);
  });

  it('refuses a failed composite probe', async () => {
    await expect(
      grainForTable(
        'laps',
        ['raceId', 'driverId', 'lap'],
        [],
        queryFrom((sql) => (sql.startsWith('SELECT COUNT(*) FROM (SELECT DISTINCT') ? failResult('locked') : okResult([[4, 0, 2, 0, 2, 0, 2]]))),
      ),
    ).rejects.toThrow(/grain query failed on laps: locked/);
    await expect(
      grainForTable(
        'laps',
        ['raceId', 'driverId', 'lap'],
        [],
        queryFrom((sql) => (sql.startsWith('SELECT COUNT(*) FROM (SELECT DISTINCT') ? failResult() : okResult([[4, 0, 2, 0, 2, 0, 2]]))),
      ),
    ).rejects.toThrow(/grain query failed on laps: unknown error/);
  });
});

describe('buildGrainBlock', () => {
  it('collects foreign-key columns per table, dedupes them and renders the block', async () => {
    const model: SemanticModel = {
      name: 'manual',
      tables: [
        { name: 'a', columns: [{ name: 'x', type: 'number' }, { name: 'fk', type: 'number' }, { name: 'fk2', type: 'number' }] },
        { name: 'b', columns: [{ name: 'y', type: 'number' }] },
        { name: 'c', columns: [{ name: 'z', type: 'number' }] },
      ],
      relationships: [
        { from: 'a', to: 'b', on: { from: 'fk', to: 'y' }, cardinality: 'many_to_one' },
        { from: 'a', to: 'b', on: { from: 'fk', to: 'y' }, cardinality: 'many_to_one' },
        { from: 'a', to: 'b', on: { from: 'fk2', to: 'y' }, cardinality: 'many_to_one' },
      ],
      dimensions: [],
      metrics: [],
      segments: [],
    };
    const queries: string[] = [];
    const block = await buildGrainBlock('alpha', model, (sql) => {
      queries.push(sql);
      if (sql.includes('"a"')) return Promise.resolve(okResult([[2, 0, 2, 1, 1, 1, 1]]));
      if (sql.includes('"c"')) return Promise.resolve(okResult([[5, 0, 5]]));
      return Promise.resolve(okResult([[3, 0, 3]]));
    });
    expect(queries).toHaveLength(3);
    expect(block.db).toBe('alpha');
    expect(block.chars).toBe(block.block.length);
    expect(block.tables).toEqual([
      { table: 'a', rows: 2, grain: ['x'], nullable: ['fk', 'fk2'] },
      { table: 'b', rows: 3, grain: ['y'], nullable: [] },
      { table: 'c', rows: 5, grain: ['z'], nullable: [] },
    ]);
    expect(block.block).toBe(
      `${GRAIN_HEADER}\n- a: 2 rows; grain: x; nullable: fk, fk2\n- b: 3 rows; grain: y; nullable: none\n- c: 5 rows; grain: z; nullable: none`,
    );
  });
});

describe('grain prompt', () => {
  it('inserts the trimmed block between the schema and the question and keeps a blank block identical to the baseline', () => {
    const context = contextOf();
    const first = FIXTURE_SLICE[0] as BirdQuestion;
    const baseline = birdSchemaPrompt(first, context);
    expect(birdGrainPrompt(first, context, '')).toEqual(baseline);
    expect(birdGrainPrompt(first, context, ' \n\t ')).toEqual(baseline);

    const prompt = birdGrainPrompt(first, context, `\n  ${GRAIN_HEADER}\n- items: 3 rows; grain: id; nullable: tag_id  \n`);
    expect(prompt).toHaveLength(1);
    const content = prompt[0]?.content as string;
    expect(content).toContain(`\n\n${GRAIN_HEADER}\n- items: 3 rows; grain: id; nullable: tag_id\n\nQuestion:`);
    expect(content.indexOf('Tables (SQLite):')).toBeLessThan(content.indexOf(GRAIN_HEADER));
    expect(content.indexOf(GRAIN_HEADER)).toBeLessThan(content.indexOf('Question:'));
  });
});

describe('decideGrainVerdict', () => {
  const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));

  it('applies the registered slice delta and exact McNemar bar', () => {
    expect(decideGrainVerdict('slice', metricsOf(), registration)).toEqual({ verdict: 'supported', reasons: [] });
    expect(decideGrainVerdict('slice', metricsOf({ deltaPp: 4.99 }), registration)).toEqual({
      verdict: 'not-supported',
      reasons: ['delta 4.99pp is below +5pp'],
    });
    expect(decideGrainVerdict('slice', metricsOf({ p: 0.05 }), registration)).toEqual({
      verdict: 'not-supported',
      reasons: ['exact McNemar p=0.05 is not below 0.05'],
    });
    const both = decideGrainVerdict('slice', metricsOf({ deltaPp: 0, p: 1 }), registration);
    expect(both.verdict).toBe('not-supported');
    expect(both.reasons).toHaveLength(2);
  });

  it('applies the registered full-dev delta and exact McNemar bar', () => {
    expect(decideGrainVerdict('full-dev', metricsOf({ deltaPp: 1, p: 0.049 }), registration)).toEqual({
      verdict: 'supported',
      reasons: [],
    });
    expect(decideGrainVerdict('full-dev', metricsOf({ deltaPp: 0.99, p: 0.06 }), registration)).toEqual({
      verdict: 'not-supported',
      reasons: ['delta 0.99pp is below +1pp', 'exact McNemar p=0.06 is not below 0.05'],
    });
  });
});

describe('runGrainArm with a scripted provider', () => {
  it('builds the grain block, runs both paired arms, judges EX and reports the paired metrics', async () => {
    const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));
    const gate = grainGate(registration, 'slice', 0);
    const questions = [
      question(2001, 'First question', GOLD),
      question(2002, 'Second question', GOLD),
      question(2003, 'Third question', 'SELECT * FROM missing_table'),
    ];
    const provider = scriptedProvider((content) => {
      const treatment = content.includes(GRAIN_HEADER);
      if (content.includes('First question')) return treatment ? GOLD : BASE_WRONG;
      if (content.includes('Second question')) return treatment ? NO_ANSWER : GOLD;
      return GOLD;
    });
    const report = await runGrainArm({
      stage: 'slice',
      provider,
      registration,
      questions,
      contexts: [contextOf()],
      gate,
      run: fixtureRun(),
      execute: (_db, sql) =>
        Promise.resolve(
          sql === GOLD
            ? { ok: true, rows: [['Apple'], ['Apricot']] }
            : sql === 'SELECT * FROM missing_table'
              ? { ok: false, error: 'no such table: missing_table' }
              : { ok: true, rows: [] },
        ),
      now: () => '2026-12-31T00:00:00.000Z',
    });
    expect(report.generatedAt).toBe('2026-12-31T00:00:00.000Z');
    expect(report.mechanism).toBe('semantic-grain-card');
    expect(report.stage).toBe('slice');
    expect(report.model).toBe('deepseek-chat');
    expect(report.provider).toBe('scripted');
    expect(report.protocol).toEqual({
      arms: 'baseline schema prompt vs identical prompt plus deterministic semantic-grain block; one call per arm, temperature 0, no repair',
      temperature: 0,
      callsPerQuestion: 1,
      blockMaxChars: 1200,
      blockTokensPerQuestion: 300,
      sliceMinDeltaPp: 5,
      fullMinDeltaPp: 1,
      alpha: 0.05,
      minDiscordantNetWins: 6,
    });
    expect(report.slice.digest).toBe(FROZEN_SLICE_DIGEST);
    expect(report.slice.corpusDigest).toBe(FROZEN_CORPUS_DIGEST);
    expect(report.slice.questionIds).toEqual([2001, 2002, 2003]);
    expect(report.gate).toEqual(gate);
    expect(report.grain).toHaveLength(1);
    const block = report.grain[0] as GrainBlock;
    expect(block.block).toContain(`${GRAIN_HEADER}\n- items: 3 rows; grain: id; nullable: tag_id\n- tags: 1 rows; grain: id; nullable: none`);
    expect(report.unjudgeable).toEqual([2003]);
    expect(report.metrics).toEqual({
      questions: 3,
      judged: 2,
      unjudgeable: 1,
      baselinePassed: 1,
      treatmentPassed: 1,
      baselineExPct: 50,
      treatmentExPct: 50,
      deltaPp: 0,
      onlyBaseline: 1,
      onlyTreatment: 1,
      bothCorrect: 0,
      bothWrong: 0,
      netWins: 0,
      p: mcnemarExact(1, 1),
      blocks: 2,
      avgBlockChars: block.chars,
    });
    expect(report.verdict).toBe('not-supported');
    expect(report.reasons).toHaveLength(2);
    expect(report.cases.map((entry) => entry.id)).toEqual([2001, 2002]);
    expect(report.cases[0]).toMatchObject({
      id: 2001,
      db: 'alpha',
      difficulty: 'simple',
      blockChars: block.chars,
      a: { sql: BASE_WRONG, ok: false },
      b: { sql: GOLD, ok: true, reason: 'match' },
    });
    expect(report.cases[1]).toMatchObject({
      id: 2002,
      a: { sql: GOLD, ok: true, reason: 'match' },
      b: { ok: false, reason: 'no-sql' },
    });
    expect(report.cases[1]?.b.sql).toBeUndefined();
    expect(report.tokens).toEqual({
      baseline: { promptTokens: 200, completionTokens: 10, cachedPromptTokens: 40 },
      treatment: { promptTokens: 200, completionTokens: 10, cachedPromptTokens: 40 },
    });
    expect(report.cost).toEqual({
      baselineCny: 0.0004,
      treatmentCny: 0.0004,
      totalCny: 0.0008,
      spentCny: 0,
      cumulativeCny: 0.0008,
    });
    expect(provider.requests).toHaveLength(4);
    for (const request of provider.requests) expect(request.temperature).toBe(0);
  });

  it('handles no usage, an unpriced model, sql errors, no-sql, a judge mismatch and all four outcome cells', async () => {
    const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));
    const questions = [
      question(3001, 'Alpha question', GOLD),
      question(3002, 'Beta question', GOLD),
      question(3003, 'Gamma question', GOLD),
      question(3004, 'Delta question', GOLD),
      question(3005, 'Epsilon question', GOLD),
      question(3006, 'Zeta question', GOLD),
    ];
    const provider = scriptedProvider((content) => {
      const treatment = content.includes(GRAIN_HEADER);
      if (content.includes('Alpha question')) return treatment ? GOLD : 'SELECT * FROM missing_table';
      if (content.includes('Beta question')) return treatment ? 'SELECT name FROM items WHERE score > 200' : GOLD;
      if (content.includes('Gamma question')) return treatment ? GOLD : 'SELECT * FROM broken';
      if (content.includes('Delta question')) return GOLD;
      if (content.includes('Epsilon question')) return treatment ? 'SELECT name FROM items WHERE score > 200' : BASE_WRONG;
      if (content.includes('Zeta question')) return treatment ? GOLD : NO_ANSWER;
      return GOLD;
    }, 'mystery-model', null);
    const report = await runGrainArm({
      stage: 'slice',
      provider,
      registration,
      questions,
      contexts: [contextOf()],
      gate: grainGate(registration, 'slice', 0.5),
      run: fixtureRun(),
      execute: (_db, sql) => {
        if (sql === GOLD) return Promise.resolve({ ok: true, rows: [['Apple'], ['Apricot']] });
        if (sql === BASE_WRONG) return Promise.resolve({ ok: true, rows: [] });
        if (sql === 'SELECT * FROM missing_table') return Promise.resolve({ ok: false });
        if (sql === 'SELECT * FROM broken') return Promise.resolve({ ok: false, error: 'locked' });
        if (sql === 'SELECT name FROM items WHERE score > 200') return Promise.resolve({ ok: true });
        return Promise.resolve({ ok: true, rows: [['Zed']] });
      },
    });
    expect(report.tokens.baseline).toEqual({ promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
    expect(report.tokens.treatment).toEqual({ promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
    expect(report.cost).toEqual({
      baselineCny: null,
      treatmentCny: null,
      totalCny: null,
      spentCny: 0.5,
      cumulativeCny: null,
    });
    const first = report.cases[0];
    const second = report.cases[1];
    const third = report.cases[2];
    const fourth = report.cases[3];
    const fifth = report.cases[4];
    const sixth = report.cases[5];
    expect(first?.a).toEqual({ sql: 'SELECT * FROM missing_table', ok: false, reason: 'sql-error' });
    expect(first?.a.error).toBeUndefined();
    expect(first?.b.ok).toBe(true);
    expect(second?.a.ok).toBe(true);
    expect(second?.b.ok).toBe(false);
    expect(second?.b.reason).not.toBe('match');
    expect(third?.a).toEqual({ sql: 'SELECT * FROM broken', ok: false, reason: 'sql-error', error: 'locked' });
    expect(third?.b.ok).toBe(true);
    expect(fourth?.a.ok).toBe(true);
    expect(fourth?.b.ok).toBe(true);
    expect(fifth?.a.ok).toBe(false);
    expect(fifth?.b.ok).toBe(false);
    expect(sixth?.a.ok).toBe(false);
    expect(sixth?.b.ok).toBe(true);
    expect(report.metrics).toMatchObject({
      questions: 6,
      judged: 6,
      baselinePassed: 2,
      treatmentPassed: 4,
      onlyBaseline: 1,
      onlyTreatment: 3,
      bothCorrect: 1,
      bothWrong: 1,
      netWins: 2,
      deltaPp: 33.33,
      p: mcnemarExact(3, 1),
    });
  });

  it('handles a gold execution without rows and usage without a cached count', async () => {
    const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));
    const provider = scriptedProvider(() => GOLD, 'deepseek-chat', { promptTokens: 10, completionTokens: 2 });
    const report = await runGrainArm({
      stage: 'slice',
      provider,
      registration,
      questions: [question(5001, 'Rows missing', 'SELECT name FROM items WHERE score > 200')],
      contexts: [contextOf()],
      gate: grainGate(registration, 'slice', 0),
      run: fixtureRun(),
      execute: (db, sql) =>
        Promise.resolve(sql === 'SELECT name FROM items WHERE score > 200' ? { ok: true } : fixtureRun()(db, sql).then((result) => (result.ok ? { ok: true, rows: [['Apple']] } : { ok: false }))),
    });
    expect(report.tokens.baseline).toEqual({ promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 });
    expect(report.tokens.treatment).toEqual({ promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 });
    expect(report.metrics.judged).toBe(1);
    expect(report.metrics.bothCorrect + report.metrics.bothWrong).toBe(1);
  });

  it('reports a zero-question run without dividing by zero', async () => {
    const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));
    const report = await runGrainArm({
      stage: 'slice',
      provider: scriptedProvider(() => GOLD),
      registration,
      questions: [],
      contexts: [],
      gate: grainGate(registration, 'slice', 0),
      run: fixtureRun(),
      execute: () => Promise.resolve({ ok: true, rows: [] }),
    });
    expect(report.metrics).toEqual({
      questions: 0,
      judged: 0,
      unjudgeable: 0,
      baselinePassed: 0,
      treatmentPassed: 0,
      baselineExPct: 0,
      treatmentExPct: 0,
      deltaPp: 0,
      onlyBaseline: 0,
      onlyTreatment: 0,
      bothCorrect: 0,
      bothWrong: 0,
      netWins: 0,
      p: mcnemarExact(0, 0),
      blocks: 0,
      avgBlockChars: 0,
    });
    expect(report.grain).toEqual([]);
    expect(report.cases).toEqual([]);
    expect(report.verdict).toBe('not-supported');
    expect(report.cost.totalCny).toBe(0);
  });

  it('refuses a question whose database has no schema context', async () => {
    const registration = loadGrainRegistration(join(ROOT, DEFAULT_PREARM));
    await expect(
      runGrainArm({
        stage: 'slice',
        provider: scriptedProvider(() => GOLD),
        registration,
        questions: [question(4001, 'Missing context', GOLD, 'beta')],
        contexts: [contextOf()],
        gate: grainGate(registration, 'slice', 0),
        run: fixtureRun(),
        execute: () => Promise.resolve({ ok: true, rows: [] }),
      }),
    ).rejects.toThrow(/no schema context for database beta/);
  });
});

describe('parseArgs and provider', () => {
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
    expect(parseArgs([
      '--stage', 'full-dev',
      '--spent', '1.5',
      '--slice-cleared',
      '--prearm', 'p.json',
      '--artifact', 'a.json',
      '--out', 'o.json',
      '--data-dir', 'd',
      '--concurrency', '2',
    ])).toEqual({
      stage: 'full-dev',
      spentCny: 1.5,
      sliceCleared: true,
      prearm: 'p.json',
      artifact: 'a.json',
      out: 'o.json',
      dataDir: 'd',
      concurrency: 2,
    });

    for (const flag of ['--stage', '--spent', '--prearm', '--artifact', '--out', '--data-dir', '--concurrency']) {
      expect(() => parseArgs([flag])).toThrow(`${flag} needs a value`);
    }
    expect(() => parseArgs(['--stage', '--slice-cleared'])).toThrow(/--stage needs a value/);
    expect(() => parseArgs(['--spent', '--out', 'x'])).toThrow(/--spent needs a value/);
    expect(() => parseArgs([])).toThrow(/--stage is required/);
    expect(() => parseArgs(['--stage', 'dev'])).toThrow(/--stage must be one of slice, full-dev, got dev/);
    expect(() => parseArgs(['--stage', 'slice', '--bogus'])).toThrow(/unrecognized argument: --bogus/);
    expect(() => parseArgs(['--stage', 'slice', '--spent', '-1'])).toThrow(/--spent must be a non-negative number/);
    expect(() => parseArgs(['--stage', 'slice', '--spent', 'abc'])).toThrow(/--spent must be a non-negative number/);
    expect(() => parseArgs(['--stage', 'slice', '--concurrency', '0'])).toThrow(/--concurrency must be a positive integer/);
    expect(() => parseArgs(['--stage', 'slice', '--concurrency', '1.5'])).toThrow(/--concurrency must be a positive integer/);
  });

  it('resolves the data directory from dependency, argument, environment or the default', () => {
    expect(resolveDataDir('/deps', '/args', '/env')).toBe('/deps');
    expect(resolveDataDir(undefined, '/args', '/env')).toBe('/args');
    expect(resolveDataDir(undefined, undefined, '/env')).toBe('/env');
    expect(resolveDataDir(undefined, undefined, undefined)).toBe(join(ROOT, DEFAULT_DATA_DIR));
  });

  it('builds the HTTP provider from the environment and refuses a missing key', () => {
    expect(() => grainProviderFromEnv({})).toThrow(/grain arm: no key/);
    expect(() => grainProviderFromEnv({ LLM_API_KEY: '' })).toThrow(/grain arm: no key/);
    expect(() => grainProviderFromEnv({ LLM_API_KEY: '', DEEPSEEK_API_KEY: '' })).toThrow(/grain arm: no key/);
    expect(() => grainProviderFromEnv({ DEEPSEEK_API_KEY: '' })).toThrow(/grain arm: no key/);

    const preferred = grainProviderFromEnv({ LLM_API_KEY: 'a', DEEPSEEK_API_KEY: 'b' });
    expect(preferred.id).toBe('http');
    expect(preferred.model).toBe('deepseek-chat');
    const fallback = grainProviderFromEnv({ DEEPSEEK_API_KEY: 'b', LLM_MODEL: 'deepseek-reasoner', LLM_BASE_URL: 'https://example.test/v1' });
    expect(fallback.model).toBe('deepseek-reasoner');
    const injected = grainProviderFromEnv({ LLM_API_KEY: 'a' }, (() => Promise.reject(new Error('unused'))) as unknown as typeof fetch);
    expect(injected.id).toBe('http');
  });
});

describe('main and runCli', () => {
  it('runs the slice end to end through the real SQLite oracle and logs through the default logger', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    const code = await main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
      provider: fixtureProvider(),
      expectedDigests: FIXTURE_EXPECTED,
      env: {},
      now: () => '2026-12-31T00:00:00.000Z',
    });
    expect(code).toBe(0);
    const report = readJson(out);
    expect(report.generatedAt).toBe('2026-12-31T00:00:00.000Z');
    expect(report.verdict).toBe('supported');
    expect(report.reasons).toEqual([]);
    expect(report.metrics).toMatchObject({
      questions: 9,
      judged: 8,
      unjudgeable: 1,
      baselinePassed: 0,
      treatmentPassed: 8,
      deltaPp: 100,
      onlyBaseline: 0,
      onlyTreatment: 8,
      bothCorrect: 0,
      bothWrong: 0,
      netWins: 8,
      blocks: 8,
    });
    expect(report.unjudgeable).toEqual([1009]);
    expect(report.grain).toHaveLength(1);
    expect(report.grain[0].block).toContain('- items: 3 rows; grain: id; nullable: tag_id');
    expect(report.grain[0].block).toContain('- tags: 1 rows; grain: id; nullable: none');
    expect(report.cost.totalCny).toBeGreaterThan(0);
    expect(logs[0]).toContain('grain arm: stage slice, 9 question(s), 1 database(s), deepseek-chat');
    expect(logs[1]).toContain('grain arm: baseline 0% (0/8), treatment 100% (8/8), delta 100pp');
    expect(logs[1]).toContain('verdict supported');
    expect(logs[2]).toContain('bill ¥');
    expect(logs[3]).toBe(`  wrote ${out}`);
  });

  it('accepts dependency overrides, logs the not-supported reasons and writes the report', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const logs: string[] = [];
    const code = await main(['--stage', 'slice'], {
      provider: unsupportedProvider(),
      prearm,
      artifact,
      dataDir,
      out,
      expectedDigests: FIXTURE_EXPECTED,
      env: {},
      run: fixtureRun(),
      log: (line) => logs.push(line),
    });
    expect(code).toBe(0);
    const report = readJson(out);
    expect(report.verdict).toBe('not-supported');
    expect(report.metrics.baselinePassed).toBe(0);
    expect(report.metrics.treatmentPassed).toBe(0);
    expect(logs.some((line) => line.includes('not supported: delta 0pp is below +5pp'))).toBe(true);
    expect(logs.some((line) => line.includes('not supported: exact McNemar p=1 is not below 0.05'))).toBe(true);
    expect(logs.some((line) => line.includes('bill ¥'))).toBe(true);
  });

  it('resolves the data directory from the environment and runs full-dev only with --slice-cleared', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const logs: string[] = [];
    const stageCode = await main(
      ['--stage', 'full-dev', '--prearm', prearm, '--artifact', artifact, '--out', out],
      {
        provider: fixtureProvider(),
        expectedDigests: FIXTURE_EXPECTED,
        env: { BIRD_DATA_DIR: dataDir },
        run: fixtureRun(),
        log: (line) => logs.push(line),
      },
    );
    expect(stageCode).toBe(4);
    expect(logs[0]).toContain('REFUSED: stage full-dev requires --slice-cleared');

    const clearedCode = await main(
      ['--stage', 'full-dev', '--slice-cleared', '--prearm', prearm, '--artifact', artifact, '--out', out],
      {
        provider: fixtureProvider(),
        expectedDigests: FIXTURE_EXPECTED,
        env: { BIRD_DATA_DIR: dataDir },
        run: fixtureRun(),
        log: (line) => logs.push(line),
      },
    );
    expect(clearedCode).toBe(0);
    const report = readJson(out);
    expect(report.stage).toBe('full-dev');
    expect(report.metrics.questions).toBe(9);
    expect(report.verdict).toBe('supported');
  });

  it('refuses both cost gates before loading the corpus or calling the provider', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const logs: string[] = [];
    const provider = fixtureProvider();
    const code = await main(
      ['--stage', 'slice', '--spent', '5', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out],
      {
        provider,
        expectedDigests: FIXTURE_EXPECTED,
        log: (line) => logs.push(line),
      },
    );
    expect(code).toBe(4);
    expect(logs).toEqual([expect.stringContaining('REFUSED: slice stage spent 5 + safety projection ¥0.197 exceeds the ¥1.00 cap')]);
    expect(provider.requests).toHaveLength(0);
  });

  it('refuses a missing registration, digests that disagree and count drift', async () => {
    const { dir, prearm, artifact, dataDir, out } = fixture();
    const base = {
      provider: fixtureProvider(),
      env: {},
      log: () => undefined,
      run: fixtureRun(),
    };
    await expect(
      main(['--stage', 'slice', '--prearm', join(dir, 'absent.json'), '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        ...base,
        expectedDigests: FIXTURE_EXPECTED,
      }),
    ).rejects.toThrow(/missing semantic-grain registration/);

    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        ...base,
        env: {},
      }),
    ).rejects.toThrow(/registration sliceDigest .* disagrees with the frozen slice/);

    const driftedArtifact = writeArtifact(workspace(), artifactRaw((raw) => {
      raw.slice.digest = '0'.repeat(16);
    }));
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', driftedArtifact, '--data-dir', dataDir, '--out', out], {
        ...base,
        expectedDigests: FIXTURE_EXPECTED,
      }),
    ).rejects.toThrow(/frozen slice artifact digest/);

    const sliceDriftRaw = fixtureRegistrationRaw();
    sliceDriftRaw.sliceN = 8;
    const sliceDrift = writeRegistration(dir, sliceDriftRaw);
    await expect(
      main(['--stage', 'slice', '--prearm', sliceDrift, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        ...base,
        expectedDigests: FIXTURE_EXPECTED,
      }),
    ).rejects.toThrow(/slice holds 9 questions, the registration pins 8/);

    const fullDriftRaw = fixtureRegistrationRaw();
    fullDriftRaw.fullDevN = 99;
    const fullDrift = writeRegistration(dir, fullDriftRaw);
    await expect(
      main(['--stage', 'full-dev', '--slice-cleared', '--prearm', fullDrift, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        ...base,
        expectedDigests: FIXTURE_EXPECTED,
      }),
    ).rejects.toThrow(/dev holds 9 questions, the registration pins 99/);
  });

  it('falls back to the environment provider and refuses when no key exists', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        expectedDigests: FIXTURE_EXPECTED,
        env: {},
        run: fixtureRun(),
        log: () => undefined,
      }),
    ).rejects.toThrow(/grain arm: no key/);
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        expectedDigests: FIXTURE_EXPECTED,
        env: { LLM_API_KEY: '' },
        run: fixtureRun(),
        log: () => undefined,
      }),
    ).rejects.toThrow(/grain arm: no key/);
    await expect(
      main(['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out], {
        expectedDigests: FIXTURE_EXPECTED,
        env: {},
        fetch: (() => Promise.reject(new Error('unused'))) as unknown as typeof fetch,
        run: fixtureRun(),
        log: () => undefined,
      }),
    ).rejects.toThrow(/grain arm: no key/);
  });

  it('logs an unpriced bill when the provider model has no listed price', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const logs: string[] = [];
    const code = await main(
      ['--stage', 'slice', '--prearm', prearm, '--artifact', artifact, '--data-dir', dataDir, '--out', out],
      {
        provider: scriptedProvider(() => BASE_WRONG, 'mystery-model'),
        expectedDigests: FIXTURE_EXPECTED,
        env: {},
        run: fixtureRun(),
        log: (line) => logs.push(line),
      },
    );
    expect(code).toBe(0);
    expect(readJson(out).cost.totalCny).toBeNull();
    expect(logs.some((line) => line.includes('bill unpriced'))).toBe(true);
  });

  it('formats both Error and non-Error thrown values', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
  });

  it('runs from the CLI wrapper, returns 0 on success and 1 on error', async () => {
    const { prearm, artifact, dataDir, out } = fixture();
    const original = process.argv;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.argv = ['node', 'eval/bird/grain-arm.ts', '--stage', 'slice'];
      const code = await runCli({
        provider: fixtureProvider(),
        prearm,
        artifact,
        dataDir,
        out,
        expectedDigests: FIXTURE_EXPECTED,
        env: {},
        run: fixtureRun(),
        log: () => undefined,
      });
      expect(code).toBe(0);
      process.argv = ['node', 'eval/bird/grain-arm.ts', '--bogus'];
      const failed = await runCli({ provider: fixtureProvider(), env: {}, run: fixtureRun(), log: () => undefined });
      expect(failed).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('grain arm: unrecognized argument: --bogus'));
      process.argv = ['node', 'eval/bird/grain-arm.ts', '--stage', 'slice', '--prearm', 'missing-relative-prearm.json'];
      const relative = await runCli({ env: {}, log: () => undefined });
      expect(relative).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(`missing semantic-grain registration at ${join(ROOT, 'missing-relative-prearm.json')}`));
    } finally {
      process.argv = original;
    }
  });
});
