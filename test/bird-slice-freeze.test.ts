/**
 * The round-467 frozen slice artifact: the join of BIRD dev's frozen 60-question slice with the
 * six round-452 arms, and the validation that keeps a drifted artifact from becoming a census.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { questionDigest } from '../eval/bird/data.js';
import { selectSlice, sliceDigest } from '../eval/semantic-bird.js';
import {
  ARM_NAMES,
  DEFAULT_OUT,
  FROZEN_CORPUS_DIGEST,
  FROZEN_EXPECTATIONS,
  FROZEN_SLICE_DIGEST,
  RUN_META,
  buildRebucketArtifact,
  freezeFromFiles,
  loadRebucketArtifact,
  main,
  parseFreezeArgs,
  parseQuestions,
  parseTables,
  runCli,
  sha256,
  validateRebucketArtifact,
} from '../eval/bird/slice-freeze.js';
import type { ArmName, FreezeExpectations, RebucketArtifact } from '../eval/bird/slice-freeze.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bird-slice-freeze-'));
  dirs.push(dir);
  return dir;
}

function tinyDev(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let id = 1;
  for (const db of ['alpha', 'beta', 'gamma']) {
    for (let index = 0; index < 2; index += 1) {
      out.push({
        question_id: id,
        db_id: db,
        question: `Question ${String(id)}?`,
        evidence: `Evidence ${String(id)}`,
        SQL: `SELECT ${String(index)}`,
        difficulty: index === 0 ? 'simple' : 'moderate',
      });
      id += 1;
    }
  }
  return out;
}

function tinyTables(): Record<string, unknown>[] {
  return ['alpha', 'beta', 'gamma'].map((db) => ({
    db_id: db,
    table_names: [`T_${db}`],
    table_names_original: [`t_${db}`],
    column_names: [[-1, '*'], [0, 'c1'], [0, 'c2']],
    column_names_original: [[-1, '*'], [0, 'c1'], [0, 'c2']],
    column_types: ['text', 'number', 'number'],
    foreign_keys: [],
  }));
}

type Planner = Record<ArmName, (id: number) => boolean>;

function selectedOf(dev: Record<string, unknown>[], tables: Record<string, unknown>[], databases: number, perDatabase: number): ReturnType<typeof selectSlice> {
  const questions = parseQuestions(dev);
  return selectSlice(questions, parseTables(tables), { databases, perDatabase });
}

function semanticArtifact(
  model: string,
  selected: ReturnType<typeof selectSlice>,
  corpusQuestions: ReturnType<typeof parseQuestions>,
  plan: Planner,
  options: { readonly omitSql?: boolean } = {},
): Record<string, unknown> {
  return {
    model,
    corpusDigest: questionDigest(corpusQuestions),
    slice: { digest: sliceDigest(selected), questionIds: selected.map((item) => item.question_id) },
    arms: ARM_NAMES.map((arm) => {
      const cases = selected.map((item) => {
        const passed = plan[arm](item.question_id);
        return {
          questionId: item.question_id,
          passed,
          ...(passed || options.omitSql === true ? {} : { sql: `SELECT wrong_${String(item.question_id)}` }),
        };
      });
      return { arm, total: cases.length, passed: cases.filter((item) => item.passed).length, cases };
    }),
  };
}

function fixture(
  plan: Planner = { schema: () => false, guide: (id) => id % 2 === 0, inline: () => true },
  options: { readonly omitSql?: boolean; readonly databases?: number; readonly perDatabase?: number } = {},
): { dev: Record<string, unknown>[]; tables: Record<string, unknown>[]; chat: Record<string, unknown>; reasoner: Record<string, unknown>; selected: ReturnType<typeof selectSlice> } {
  const dev = tinyDev();
  const tables = tinyTables();
  const databases = options.databases ?? 2;
  const perDatabase = options.perDatabase ?? 1;
  const selected = selectedOf(dev, tables, databases, perDatabase);
  const questions = parseQuestions(dev);
  return {
    dev,
    tables,
    selected,
    chat: semanticArtifact('chat-model', selected, questions, plan, options),
    reasoner: semanticArtifact('reasoner-model', selected, questions, plan, options),
  };
}

function build(): RebucketArtifact {
  const data = fixture();
  return buildRebucketArtifact(data.dev, data.tables, data.chat, data.reasoner, {
    databases: 2,
    perDatabase: 1,
    chatSha256: 'a'.repeat(64),
    reasonerSha256: 'b'.repeat(64),
  });
}

function writeFixture(dir: string): { dev: string; tables: string; chat: string; reasoner: string } {
  const data = fixture();
  const dev = join(dir, 'dev.json');
  const tables = join(dir, 'tables.json');
  const chat = join(dir, 'chat.json');
  const reasoner = join(dir, 'reasoner.json');
  writeFileSync(dev, JSON.stringify(data.dev));
  writeFileSync(tables, JSON.stringify(data.tables));
  writeFileSync(chat, JSON.stringify(data.chat));
  writeFileSync(reasoner, JSON.stringify(data.reasoner));
  return { dev, tables, chat, reasoner };
}

describe('constants, parsing and building', () => {
  it('exposes the frozen digests, run metadata and expectations', () => {
    expect(FROZEN_SLICE_DIGEST).toBe('2f0843cacf0704c7');
    expect(FROZEN_CORPUS_DIGEST).toBe('db9e8a1aba23ddd9');
    expect(FROZEN_EXPECTATIONS).toEqual({ sliceDigest: FROZEN_SLICE_DIGEST, corpusDigest: FROZEN_CORPUS_DIGEST, questions: 60 });
    expect(RUN_META.chat).toEqual({ model: 'deepseek-chat', run: 52666358398 });
    expect(RUN_META.reasoner).toEqual({ model: 'deepseek-reasoner', run: 52666361500 });
    expect(ARM_NAMES).toEqual(['schema', 'guide', 'inline']);
    expect(DEFAULT_OUT).toBe('eval/baseline/bird-slice-60.json');
    expect(sha256('x')).toBe('2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881');
  });

  it('parses questions and refuses malformed entries', () => {
    const parsed = parseQuestions(tinyDev());
    expect(parsed[0]).toEqual({
      question_id: 1,
      db_id: 'alpha',
      question: 'Question 1?',
      evidence: 'Evidence 1',
      SQL: 'SELECT 0',
      difficulty: 'simple',
    });
    const noEvidence = parseQuestions([{ ...tinyDev()[0], evidence: 7 }]);
    expect(noEvidence[0]?.evidence).toBe('');
    expect(() => parseQuestions({})).toThrow(/dev file must be a JSON array/);
    expect(() => parseQuestions([null])).toThrow(/dev\[0\] must be an object/);
    expect(() => parseQuestions([{ ...tinyDev()[0], question_id: 1.5 }])).toThrow(/question_id must be an integer/);
    expect(() => parseQuestions([{ ...tinyDev()[0], question_id: 'x' }])).toThrow(/question_id must be a number/);
    expect(() => parseQuestions([{ ...tinyDev()[0], db_id: 1 }])).toThrow(/dev\[0\]\.db_id must be a string/);
    expect(() => parseQuestions([{ ...tinyDev()[0], question: 1 }])).toThrow(/dev\[0\]\.question must be a string/);
    expect(() => parseQuestions([{ ...tinyDev()[0], SQL: 1 }])).toThrow(/dev\[0\]\.SQL must be a string/);
    expect(() => parseQuestions([{ ...tinyDev()[0], difficulty: 1 }])).toThrow(/dev\[0\]\.difficulty must be a string/);
  });

  it('parses tables, falling back to the readable names when originals are absent', () => {
    const tables = parseTables(tinyTables());
    expect(tables.get('alpha')?.tableNames).toEqual(['t_alpha']);
    expect(tables.get('alpha')?.tableNamesReadable).toEqual(['T_alpha']);
    const fallback = parseTables([
      {
        db_id: 'one',
        table_names: ['t'],
        column_names: [[-1, '*'], [0, 'c']],
        column_types: ['text'],
        foreign_keys: [],
      },
    ]);
    expect(fallback.get('one')?.tableNames).toEqual(['t']);
    expect(fallback.get('one')?.columnNames).toEqual([[-1, '*'], [0, 'c']]);

    expect(() => parseTables({})).toThrow(/dev_tables file must be a JSON array/);
    expect(() => parseTables([null])).toThrow(/dev_tables\[0\] must be an object/);
    expect(() => parseTables([{ db_id: 1 }])).toThrow(/dev_tables\[0\]\.db_id must be a string/);
    expect(() => parseTables([{ db_id: 'a' }])).toThrow(/needs table_names, column_names and column_types arrays/);
    expect(() =>
      parseTables([{ db_id: 'a', table_names: [], column_names: [], column_types: [] }]),
    ).toThrow(/needs readable names and foreign_keys/);
  });

  it('joins the slice with both artifacts into a validated derived artifact', () => {
    const artifact = build();
    expect(artifact.schemaVersion).toBe(1);
    expect(artifact.kind).toBe('bird-slice-rebucket');
    expect(artifact.slice.databases).toEqual(['alpha', 'beta']);
    expect(artifact.slice.questionIds).toEqual([1, 3]);
    expect(artifact.slice.perDatabase).toBe(1);
    expect(artifact.slice.digest).toMatch(/^[0-9a-f]{16}$/);
    expect(artifact.questions).toHaveLength(2);
    expect(artifact.questions[0]).toMatchObject({ id: 1, db: 'alpha', difficulty: 'simple', gold: 'SELECT 0' });
    expect(artifact.runs.chat).toMatchObject({ model: 'chat-model', run: 52666358398, artifactSha256: 'a'.repeat(64) });
    expect(artifact.runs.reasoner).toMatchObject({ model: 'reasoner-model', run: 52666361500, artifactSha256: 'b'.repeat(64) });
    expect(artifact.runs.chat.arms.schema).toMatchObject({ passed: 0, total: 2 });
    expect(artifact.runs.chat.arms.schema.failures).toEqual([
      { id: 1, passed: false, sql: 'SELECT wrong_1' },
      { id: 3, passed: false, sql: 'SELECT wrong_3' },
    ]);
    expect(artifact.runs.chat.arms.guide.passed).toBe(0);
    expect(artifact.runs.chat.arms.guide.failures).toHaveLength(2);
    expect(artifact.runs.chat.arms.inline).toEqual({ passed: 2, total: 2, failures: [] });
    expect(validateRebucketArtifact(JSON.parse(JSON.stringify(artifact)) as unknown)).toEqual(artifact);
  });

  it('omits sql from a failure that carried none, and uses default shas when not supplied', () => {
    const data = fixture(undefined, { omitSql: true });
    const artifact = buildRebucketArtifact(data.dev, data.tables, data.chat, data.reasoner, { databases: 2, perDatabase: 1 });
    expect(artifact.runs.chat.artifactSha256).toBe('');
    expect(artifact.runs.chat.arms.schema.failures[0]).toEqual({ id: 1, passed: false });
  });

  it('refuses malformed semantic-bird artifacts and slice/corpus mismatches', () => {
    const data = fixture();
    const call = (chat: unknown, reasoner: unknown = data.reasoner): RebucketArtifact =>
      buildRebucketArtifact(data.dev, data.tables, chat, reasoner, { databases: 2, perDatabase: 1 });
    expect(() => call(null)).toThrow(/chat artifact must be an object/);
    expect(() => call({ ...data.chat, model: 1 })).toThrow(/chat\.model must be a string/);
    expect(() => call({ ...data.chat, corpusDigest: 1 })).toThrow(/chat\.corpusDigest must be a string/);
    expect(() => call({ ...data.chat, slice: null })).toThrow(/chat\.slice must be an object/);
    expect(() => call({ ...data.chat, slice: {} })).toThrow(/chat\.slice\.digest must be a string/);
    expect(() => call({ ...data.chat, arms: 'x' })).toThrow(/chat\.arms must be an array/);
    expect(() => call({ ...data.chat, arms: [null] })).toThrow(/chat\.arms\[0\] must be an object/);
    expect(() => call({ ...data.chat, arms: [{ ...(data.chat.arms as any[])[0], arm: 'nope' }] })).toThrow(/unknown arm nope/);
    const repeated = [(data.chat.arms as any[])[0], (data.chat.arms as any[])[0]];
    expect(() => call({ ...data.chat, arms: repeated })).toThrow(/repeats arm schema/);
    expect(() => call({ ...data.chat, arms: (data.chat.arms as any[]).slice(0, 2) })).toThrow(/missing arm inline/);
    const firstArm = (index: number, patch: Record<string, unknown>): Record<string, unknown> => ({
      ...data.chat,
      arms: (data.chat.arms as any[]).map((arm, at) => (at === index ? { ...arm, ...patch } : arm)),
    });
    expect(() => call(firstArm(0, { total: 'x' }))).toThrow(/chat\.schema\.total must be a number/);
    expect(() => call(firstArm(0, { passed: 1.5 }))).toThrow(/chat\.schema\.passed must be an integer/);
    expect(() => call(firstArm(0, { cases: 'x' }))).toThrow(/chat\.schema\.cases must be an array/);
    expect(() => call(firstArm(0, { cases: [null] }))).toThrow(/chat\.schema\.cases\[0\] must be an object/);
    expect(() =>
      call(firstArm(0, { cases: [{ passed: false }, { questionId: 3, passed: false }] })),
    ).toThrow(/chat\.schema\.cases\[0\]\.questionId must be a number/);
    expect(() => call(firstArm(0, { cases: [{ questionId: 1, passed: 1 }] }))).toThrow(
      /chat\.schema\.cases\[0\]\.passed must be a boolean/,
    );
    expect(() => call({ ...data.chat, slice: { digest: '0000000000000000' } })).toThrow(
      /chat artifact was taken on slice digest 0000000000000000/,
    );
    expect(() => call({ ...data.chat, corpusDigest: '0000000000000000' })).toThrow(
      /chat artifact was taken on corpus digest 0000000000000000/,
    );
    expect(() => call(data.chat, { ...data.reasoner, corpusDigest: '0000000000000000' })).toThrow(
      /reasoner artifact was taken on corpus digest 0000000000000000/,
    );
  });

  it('refuses a joined arm whose cases do not cover the slice, repeat, or disagree on passed', () => {
    const data = fixture();
    const mutated = (patch: (arm: Record<string, any>) => void): Record<string, unknown> => {
      const copy = structuredClone(data.chat) as Record<string, any>;
      patch(copy.arms[0]);
      return copy;
    };
    const buildMutated = (chat: unknown): RebucketArtifact =>
      buildRebucketArtifact(data.dev, data.tables, chat, data.reasoner, { databases: 2, perDatabase: 1 });
    expect(() => buildMutated(mutated((arm) => { arm.total = 99; }))).toThrow(/total 99 does not match 2 cases/);
    expect(() => buildMutated(mutated((arm) => { arm.cases.push({ questionId: 999, passed: true }); arm.total += 1; }))).toThrow(
      /case 999 is not in the frozen slice/,
    );
    expect(() => buildMutated(mutated((arm) => { arm.cases[1] = { ...arm.cases[0] }; }))).toThrow(/case 1 appears twice/);
    expect(() =>
      buildMutated(
        mutated((arm) => {
          arm.cases = [arm.cases[0]];
          arm.total = 1;
          arm.passed = 0;
        }),
      ),
    ).toThrow(/1 cases joined against 2 slice questions/);
    expect(() => buildMutated(mutated((arm) => { arm.passed = 2; }))).toThrow(/passed count 2 disagrees with 0 passed cases/);
  });
});

describe('validateRebucketArtifact', () => {
  function mutate(mutator: (copy: Record<string, any>) => void, pattern: RegExp): void {
    const copy = JSON.parse(JSON.stringify(build())) as Record<string, any>;
    mutator(copy);
    expect(() => validateRebucketArtifact(copy)).toThrow(pattern);
  }

  it('refuses every malformed top-level, slice, question, run and arm shape', () => {
    expect(() => validateRebucketArtifact(null)).toThrow(/must be an object/);
    expect(() => validateRebucketArtifact('x')).toThrow(/must be an object/);
    mutate((copy) => { copy.schemaVersion = 2; }, /schemaVersion must be 1/);
    mutate((copy) => { copy.kind = 'other'; }, /kind must be bird-slice-rebucket/);
    mutate((copy) => { copy.note = 3; }, /note must be a string/);
    mutate((copy) => { copy.slice = null; }, /rebucket artifact slice must be an object/);
    mutate((copy) => { copy.slice.digest = 'zz'; }, /slice\.digest must be a 16-character hex digest/);
    mutate((copy) => { copy.slice.corpusDigest = 3; }, /slice\.corpusDigest must be a string/);
    mutate((copy) => { copy.slice.databases = 'x'; }, /slice\.databases must be a non-empty array of strings/);
    mutate((copy) => { copy.slice.databases = []; }, /slice\.databases must be a non-empty array of strings/);
    mutate((copy) => { copy.slice.databases = [1]; }, /slice\.databases must be a non-empty array of strings/);
    mutate((copy) => { copy.slice.questionIds = 'x'; }, /slice\.questionIds must be an array/);
    mutate((copy) => { copy.slice.questionIds = [1, 1]; }, /slice\.questionIds must not repeat/);
    mutate((copy) => { copy.slice.questionIds = [1.5, 3]; }, /questionIds\[0\] must be an integer/);
    mutate((copy) => { copy.slice.perDatabase = 0; }, /slice\.perDatabase must be a positive integer/);
    mutate((copy) => { copy.questions = 'x'; }, /questions must be an array/);
    mutate((copy) => { copy.questions[0] = null; }, /questions\[0\] must be an object/);
    mutate((copy) => { copy.questions[0].id = 999; }, /questions\[0\]\.id 999 is not in slice\.questionIds/);
    mutate((copy) => { copy.questions[0].db = 3; }, /questions\[0\]\.db must be a string/);
    mutate((copy) => { copy.questions[0].difficulty = 3; }, /questions\[0\]\.difficulty must be a string/);
    mutate((copy) => { copy.questions[0].question = 3; }, /questions\[0\]\.question must be a string/);
    mutate((copy) => { copy.questions[0].evidence = 3; }, /questions\[0\]\.evidence must be a string/);
    mutate((copy) => { copy.questions[0].gold = 3; }, /questions\[0\]\.gold must be a string/);
    mutate((copy) => { copy.questions = [copy.questions[0]]; }, /questions length 1 does not match 2 slice ids/);
    mutate((copy) => { copy.questions[1].id = copy.questions[0].id; }, /questions repeat a question id/);
    mutate((copy) => { copy.runs = null; }, /rebucket artifact runs must be an object/);
    mutate((copy) => { delete copy.runs.reasoner; }, /runs\.reasoner must be an object/);
    mutate((copy) => { copy.runs.chat = null; }, /runs\.chat must be an object/);
    mutate((copy) => { copy.runs.chat.model = 3; }, /runs\.chat\.model must be a string/);
    mutate((copy) => { copy.runs.chat.run = 'x'; }, /runs\.chat\.run must be a number/);
    mutate((copy) => { copy.runs.chat.artifactSha256 = 'abc'; }, /artifactSha256 must be a 64-character hex digest/);
    mutate((copy) => { copy.runs.chat.arms = null; }, /runs\.chat\.arms must be an object/);
    mutate((copy) => { copy.runs.chat.arms.schema = null; }, /runs\.chat\.arms\.schema must be an object/);
    mutate((copy) => { copy.runs.chat.arms.schema.passed = 'x'; }, /schema\.passed must be a number/);
    mutate((copy) => { copy.runs.chat.arms.schema.total = 'x'; }, /schema\.total must be a number/);
    mutate((copy) => { copy.runs.chat.arms.schema.passed = 5; }, /passed exceeds total/);
    mutate((copy) => { copy.runs.chat.arms.schema.failures = 'x'; }, /schema\.failures must be an array/);
    mutate((copy) => { copy.runs.chat.arms.schema.failures[0] = null; }, /failures\[0\] must be an object/);
    mutate((copy) => { copy.runs.chat.arms.schema.failures[0].id = 999; }, /failure 999 is not in the slice/);
    mutate((copy) => { copy.runs.chat.arms.schema.failures[1] = copy.runs.chat.arms.schema.failures[0]; }, /repeats failure 1/);
    mutate((copy) => { copy.runs.chat.arms.schema.failures[0].passed = true; }, /must have passed false/);
    mutate((copy) => { copy.runs.chat.arms.schema.failures[0].sql = 3; }, /sql must be a string when present/);
    mutate((copy) => { copy.runs.chat.arms.schema.failures.pop(); }, /1 failures do not match total-passed 2/);
    mutate((copy) => {
      copy.runs.chat.arms.schema.total = 3;
      copy.runs.chat.arms.schema.passed = 1;
    }, /failures do not cover the 1 non-passed slice questions/);
  });
});

describe('CLI and file freezing', () => {
  it('parses freeze flags, defaults and refusals', () => {
    expect(parseFreezeArgs(['--dev', 'd', '--tables', 't', '--chat', 'c', '--reasoner', 'r'])).toEqual({
      dev: 'd',
      tables: 't',
      chat: 'c',
      reasoner: 'r',
      out: DEFAULT_OUT,
    });
    expect(parseFreezeArgs(['--dev', 'd', '--tables', 't', '--chat', 'c', '--reasoner', 'r', '--out', 'o']).out).toBe('o');
    expect(() => parseFreezeArgs(['--dev', 'd'])).toThrow(/--dev, --tables, --chat and --reasoner are required/);
    expect(() => parseFreezeArgs(['--dev'])).toThrow(/--dev needs a value/);
    expect(() => parseFreezeArgs(['--dev', 'd', '--tables', '--chat', 'c'])).toThrow(/--tables needs a value/);
    expect(() => parseFreezeArgs(['--zap'])).toThrow(/unrecognized argument: --zap/);
    expect(() => parseFreezeArgs(['--dev', 'd', '--tables', 't', '--chat', 'c', '--reasoner'])).toThrow(/--reasoner needs a value/);
    expect(() => parseFreezeArgs(['--dev', 'd', '--tables', 't', '--chat', 'c', '--reasoner', 'r', '--out'])).toThrow(/--out needs a value/);
  });

  it('writes the artifact, checks the expected digests and refuses every drift', () => {
    const dir = workspace();
    const files = writeFixture(dir);
    const out = join(dir, 'nested', 'out.json');
    const data = fixture();
    const selected = data.selected;
    const expected: FreezeExpectations = {
      sliceDigest: sliceDigest(selected),
      corpusDigest: questionDigest(parseQuestions(data.dev)),
      questions: selected.length,
    };
    const slice = { databases: 2, perDatabase: 1 };
    const artifact = freezeFromFiles({ ...files, out }, out, expected, slice);
    expect(artifact.slice.questionIds).toEqual([1, 3]);
    expect(loadRebucketArtifact(out)).toEqual(artifact);
    expect(artifact.runs.chat.artifactSha256).toBe(sha256(readFileSync(files.chat)));
    expect(artifact.runs.reasoner.artifactSha256).toBe(sha256(readFileSync(files.reasoner)));
    expect(artifact.runs.chat.model).toBe('chat-model');

    expect(() => freezeFromFiles({ ...files, out }, out, undefined, slice)).toThrow(/slice digest .* is not the frozen 2f0843cacf0704c7/);
    expect(() => freezeFromFiles({ ...files, out }, out, { ...expected, corpusDigest: '0'.repeat(16) }, slice)).toThrow(
      /corpus digest .* is not the frozen/,
    );
    expect(() => freezeFromFiles({ ...files, out }, out, { ...expected, questions: 99 }, slice)).toThrow(
      /frozen slice holds 2 questions, expected 99/,
    );

    expect(() => freezeFromFiles({ ...files, dev: join(dir, 'missing.json'), out }, out, expected, slice)).toThrow(/missing .*missing\.json/);
    expect(() => freezeFromFiles({ ...files, tables: join(dir, 'missing.json'), out }, out, expected, slice)).toThrow(/missing .*missing\.json/);
    expect(() => freezeFromFiles({ ...files, chat: join(dir, 'missing.json'), out }, out, expected, slice)).toThrow(/missing .*missing\.json/);
    expect(() => freezeFromFiles({ ...files, reasoner: join(dir, 'missing.json'), out }, out, expected, slice)).toThrow(/missing .*missing\.json/);
  });

  it('prints the summary from main with injected expectations', () => {
    const dir = workspace();
    const files = writeFixture(dir);
    const data = fixture();
    const expected: FreezeExpectations = {
      sliceDigest: sliceDigest(data.selected),
      corpusDigest: questionDigest(parseQuestions(data.dev)),
      questions: data.selected.length,
    };
    const out = join(dir, 'frozen.json');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    expect(
      main(
        ['--dev', files.dev, '--tables', files.tables, '--chat', files.chat, '--reasoner', files.reasoner, '--out', out],
        expected,
        { databases: 2, perDatabase: 1 },
      ),
    ).toBe(0);
    expect(lines[0]).toContain('bird slice freeze: 2 questions from alpha, beta');
    expect(lines[1]).toContain('chat (chat-model, run 52666358398): schema 0/2, guide 0/2, inline 2/2');
    expect(lines[2]).toContain('reasoner (reasoner-model, run 52666361500)');
    expect(lines[3]).toBe(`  wrote ${out}`);
  });

  it('turns a CLI failure into exit code 1 with a message', () => {
    const original = process.argv;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.argv = ['node', 'eval/bird/slice-freeze.ts', '--bogus'];
      expect(runCli()).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('bird slice freeze: unrecognized argument: --bogus'));
    } finally {
      process.argv = original;
    }
  });
});
