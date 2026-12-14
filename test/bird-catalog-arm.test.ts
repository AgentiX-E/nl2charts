import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import type { AskContext, ToolFailure } from '@agentix-e/nl2charts-mcp';
import { createSqliteEngine } from '@agentix-e/nl2charts-node';
import {
  ARMS,
  CATALOG_CORPUS,
  EXPECTED_SOURCE,
  PREREGISTRATION,
  assertSelfProof,
  catalogAskFor,
  describeReading,
  main,
  openOracleRunner,
  oracleEngine,
  parseArgs,
  readCatalogArm,
  summariseArm,
  verdictOf,
} from '../eval/bird/catalog-arm.js';
import type { CaseRecord, CatalogReading, Options } from '../eval/bird/catalog-arm.js';
import type { BirdQuestion } from '../eval/bird/data.js';
import type { OracleResult } from '../eval/bird/oracle.js';

const GOLD_ROWS: OracleResult['rows'] = [
  ['Alice'],
  ['Bob'],
];

const GOLD_SQL = 'SELECT name FROM singer ORDER BY name';

const FIXED_ORACLE = {
  run: async (_db: string, _sql: string): Promise<OracleResult> => ({
    ok: true,
    columns: ['name'],
    rows: GOLD_ROWS,
    ms: 0,
  }),
};

const directories: string[] = [];
let oracleCalls = 0;

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop() as string;
    rmSync(directory, { recursive: true, force: true });
  }
});

function question(overrides: Partial<BirdQuestion> = {}): BirdQuestion {
  return {
    question_id: 1,
    db_id: 'shop',
    question: 'List the names of the singers.',
    evidence: 'singer names live in singer.name',
    SQL: GOLD_SQL,
    difficulty: 'simple',
    ...overrides,
  };
}

interface Corpus {
  readonly root: string;
  readonly tables: string;
  readonly questions: string;
  readonly descriptions: string;
  readonly databases: string;
  readonly out: string;
}

function makeCorpus(questions: readonly BirdQuestion[], options: { readonly tables?: unknown } = {}): Corpus {
  const root = mkdtempSync(join(tmpdir(), 'catalog-arm-'));
  directories.push(root);
  const databases = join(root, 'dev_databases');
  mkdirSync(join(databases, 'shop', 'database_description'), { recursive: true });
  const writer = new DatabaseSync(join(databases, 'shop', 'shop.sqlite'));
  writer.exec(`
    create table singer (id integer primary key, name text, age integer);
    insert into singer (id, name, age) values (1, 'Alice', 30), (2, 'Bob', 25);
  `);
  writer.close();
  writeFileSync(
    join(databases, 'shop', 'database_description', 'singer.csv'),
    'original_column_name,column_description,value_description\nid,identifier,\nname,the singer name,\nage,years old,\n',
  );
  const tables = join(root, 'dev_tables.json');
  writeFileSync(
    tables,
    JSON.stringify(
      options.tables ?? [
        {
          db_id: 'shop',
          table_names: ['singer'],
          table_names_original: ['singer'],
          column_names: [[-1, '*'], [0, 'id'], [0, 'name'], [0, 'age']],
          column_names_original: [[-1, '*'], [0, 'id'], [0, 'name'], [0, 'age']],
          column_types: ['text', 'INTEGER', 'text', 'INTEGER'],
          primary_keys: [1],
          foreign_keys: [],
        },
      ],
    ),
  );
  const questionsFile = join(root, 'mini_dev_sqlite.json');
  writeFileSync(questionsFile, JSON.stringify(questions));
  return {
    root,
    tables,
    questions: questionsFile,
    descriptions: databases,
    databases,
    out: join(root, 'out.json'),
  };
}

/** A real SQLite runner, kept local to the tests that assert on the fixed gold fixture. */
async function openLocalRunner(corpus: Corpus, db: string, maxRows: number): Promise<Runner> {
  const engine = await createSqliteEngine({ path: join(corpus.databases, db, `${db}.sqlite`), readOnly: true });
  return createRunner({ engine, maxRows });
}

function optionsOf(corpus: Corpus, overrides: Partial<Options> = {}): Options {
  return {
    ...parseArgs([
      '--tables', corpus.tables,
      '--questions', corpus.questions,
      '--descriptions', corpus.descriptions,
      '--databases', corpus.databases,
      '--oracle', resolve('eval/bird/oracle.py'),
      '--out', corpus.out,
      '--model', 'fake-model',
      '--concurrency', '2',
    ]),
    ...overrides,
  };
}

/** A model whose statement depends on whether the card carries the corpus comment. */
function schemaAwareProvider(): { provider: LlmProvider; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    provider: {
      id: 'fake',
      model: 'fake',
      complete: async (request) => {
        calls += 1;
        const prompt = request.messages.map((message) => message.content).join('\n');
        const sql = prompt.includes('the singer name') ? GOLD_SQL : 'SELECT id FROM singer ORDER BY id';
        return {
          text: `\`\`\`sql\n${sql}\n\`\`\``,
          model: 'fake-served',
          usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 4 },
        };
      },
    },
  };
}

function fixedProvider(sql: string): { provider: LlmProvider; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    provider: {
      id: 'fake',
      model: 'fake',
      complete: async () => {
        calls += 1;
        return {
          text: `\`\`\`sql\n${sql}\n\`\`\``,
          model: 'fake-served',
          usage: { promptTokens: 8, completionTokens: 1 },
        };
      },
    },
  };
}

describe('parseArgs', () => {
  it('defaults to the Mini-Dev corpus this repository caches', () => {
    const options = parseArgs([]);
    expect(options.tables).toContain('dev_tables.json');
    expect(options.questions).toContain('mini_dev_sqlite.json');
    expect(options.descriptions).toContain('dev_databases');
    expect(options.databases).toContain('dev_databases');
    expect(options.oracle).toContain('oracle.py');
    expect(options.out).toContain('bird-catalog.json');
    expect(options.model).toBe('deepseek-chat');
    expect(options.maxRows).toBe(10_000);
    expect(options.concurrency).toBe(8);
    expect(options.limit).toBeUndefined();
  });

  it('takes every flag from the command line', () => {
    const options = parseArgs([
      '--tables', 'a.json',
      '--questions', 'b.json',
      '--descriptions', 'c',
      '--databases', 'd',
      '--oracle', 'e.py',
      '--out', 'f.json',
      '--model', 'm',
      '--max-rows', '50',
      '--concurrency', '2',
      '--limit', '7',
    ]);
    expect(options).toEqual({
      tables: 'a.json',
      questions: 'b.json',
      descriptions: 'c',
      databases: 'd',
      oracle: 'e.py',
      out: 'f.json',
      model: 'm',
      maxRows: 50,
      concurrency: 2,
      limit: 7,
    });
  });

  it('ignores a flag with no value rather than reading the next flag', () => {
    expect(parseArgs(['--tables']).tables).toContain('dev_tables.json');
  });

  it('refuses a non-positive or non-integer limit', () => {
    for (const argv of [
      ['--limit', '0'],
      ['--limit', 'abc'],
      ['--max-rows', '0'],
      ['--concurrency', '1.5'],
    ]) {
      expect(() => parseArgs(argv)).toThrow(/positive integer/);
    }
  });
});

describe('verdictOf', () => {
  it('calls catalog insufficient only when corpus is ahead and the exact test is significant', () => {
    expect(verdictOf(0, 6, 0.6)).toBe('catalog-insufficient');
    expect(verdictOf(1, 1, 0.1)).toBe('catalog-sufficient-or-indistinguishable');
    expect(verdictOf(3, 0, -0.3)).toBe('catalog-sufficient-or-indistinguishable');
  });
});

describe('summariseArm and the self-proof', () => {
  const token = { prompt: 10, completion: 2, cached: 4, unbilled: 0 };

  function record(overrides: Partial<CaseRecord>): CaseRecord {
    return {
      id: '1',
      db: 'shop',
      arm: 'catalog',
      passed: true,
      strict: false,
      reason: 'match',
      sql: GOLD_SQL,
      attempts: 1,
      calls: 1,
      tokens: token,
      schemaSource: 'server',
      schemaTables: 1,
      ...overrides,
    };
  }

  it('sums calls, tokens, strict passes and observed sources', () => {
    const summary = summariseArm('catalog', [
      record({ id: '1' }),
      record({ id: '2', strict: true, passed: false, reason: 'values' }),
      record({ id: '3', schemaSource: undefined, passed: false, reason: 'error' }),
    ]);
    expect(summary.total).toBe(3);
    expect(summary.passed).toBe(1);
    expect(summary.strictPassed).toBe(1);
    expect(summary.calls).toBe(3);
    expect(summary.tokens).toEqual({ prompt: 30, completion: 6, cached: 12, unbilled: 0 });
    expect(summary.observedSources).toEqual({ server: 2 });
    expect(summary.expectedSource).toBe('server');
    expect(summary.wilson.low).toBeLessThan(summary.accuracy);
  });

  it('passes the self-proof when every payload names the expected source', () => {
    expect(() => assertSelfProof('catalog', [record({})])).not.toThrow();
  });

  it('refuses a payload naming the other arm’s source', () => {
    expect(() => assertSelfProof('corpus', [record({ schemaSource: 'server' })])).toThrow(
      /schemaSource 'server', expected 'caller'/,
    );
  });

  it('refuses a run whose payloads prove nothing, including an all-failure run', () => {
    expect(() => assertSelfProof('catalog', [])).toThrow(/no payload reported schemaSource 'server'/);
    expect(() => assertSelfProof('catalog', [record({ schemaSource: undefined })])).toThrow(/not proven/);
  });
});

describe('catalogAskFor', () => {
  it('reads the catalog through the CLI helper', async () => {
    const corpus = makeCorpus([question()]);
    const runner = await openLocalRunner(corpus, 'shop', 100);
    try {
      const provider = fixedProvider(GOLD_SQL).provider;
      const ask = await catalogAskFor(runner, provider);
      expect(ask.schema?.map((table) => table.table)).toEqual(['singer']);
      expect(ask.provider).toBe(provider);
    } finally {
      await runner.close();
    }
  });

  it('turns a catalog read failure into a throw naming the dialect', async () => {
    const fake: Runner = {
      sql: async () => {
        throw new Error('unused');
      },
      stream: async function* () {},
      close: async () => {},
      capabilities: { engine: 'warehouse', dialect: 'snowflake', streaming: false, maxRows: 10 },
    };
    await expect(catalogAskFor(fake, fixedProvider(GOLD_SQL).provider)).rejects.toThrow(/no catalog query/);
  });
});

describe('readCatalogArm on a real SQLite database', () => {
  it('pairs the server catalog against the corpus schema and proves the schema sources', async () => {
    const questions = [1, 2, 3, 4, 5, 6].map((id) =>
      question({ question_id: id, ...(id === 6 ? { evidence: '' } : {}) }),
    );
    const corpus = makeCorpus(questions);
    const model = schemaAwareProvider();
    const reading = await readCatalogArm(optionsOf(corpus), {
      provider: model.provider,
      oracle: FIXED_ORACLE,
      openRunner: (db, maxRows) => openLocalRunner(corpus, db, maxRows),
    });

    expect(reading.corpus).toBe(CATALOG_CORPUS);
    expect(reading.preregistration).toBe(PREREGISTRATION);
    expect(reading.questions).toBe(6);
    expect(reading.evaluated).toBe(6);
    expect(reading.excluded).toEqual([]);
    expect(reading.repeats).toBe(0);
    expect(reading.verdict).toBe('catalog-insufficient');

    const catalog = reading.arms.find((arm) => arm.arm === 'catalog');
    const corpusArm = reading.arms.find((arm) => arm.arm === 'corpus');
    expect(catalog?.observedSources).toEqual({ server: 6 });
    expect(corpusArm?.observedSources).toEqual({ caller: 6 });
    expect(catalog?.passed).toBe(0);
    expect(corpusArm?.passed).toBe(6);
    expect(catalog?.total).toBe(6);
    expect(catalog?.calls).toBe(6);
    expect(catalog?.tokens.prompt).toBe(60);
    expect(catalog?.tokens.cached).toBe(24);
    expect(catalog?.tokens.completion).toBe(12);
    expect(reading.paired.onlyCatalog).toBe(0);
    expect(reading.paired.onlyCorpus).toBe(6);
    expect(reading.paired.deltaPp).toBe(100);
    expect(reading.paired.p).toBeLessThan(0.05);
    expect(model.calls()).toBe(12);
    expect(reading.cases).toHaveLength(12);
    expect(reading.cases.find((entry) => entry.arm === 'catalog')?.schemaTables).toBe(1);
    expect(reading.cases.find((entry) => entry.arm === 'corpus')?.sql).toBe(GOLD_SQL);
  });

  it('reports catalog sufficient when both arms answer the same', async () => {
    const corpus = makeCorpus([question({ question_id: 1 }), question({ question_id: 2 })]);
    const model = fixedProvider(GOLD_SQL);
    const reading = await readCatalogArm(optionsOf(corpus, { limit: 2 }), {
      provider: model.provider,
      oracle: FIXED_ORACLE,
      openRunner: (db, maxRows) => openLocalRunner(corpus, db, maxRows),
    });
    expect(reading.questions).toBe(2);
    expect(reading.arms.every((arm) => arm.passed === 2)).toBe(true);
    expect(reading.paired.deltaPp).toBe(0);
    expect(reading.verdict).toBe('catalog-sufficient-or-indistinguishable');
  });

  it('records thrown and failed calls while other cases still prove both sources', async () => {
    const corpus = makeCorpus([
      question({ question_id: 1 }),
      question({ question_id: 2 }),
      question({ question_id: 3 }),
    ]);
    const ask = async (_context: AskContext, args: Record<string, unknown>): Promise<Record<string, unknown> | ToolFailure> => {
      // The question text is the same for every case; the call order identifies the arm.
      callIndex += 1;
      const source = args.schema === undefined ? 'server' : 'caller';
      if (callIndex === 1) throw new Error('first call threw');
      if (callIndex === 4) throw 'a string throw';
      if (callIndex === 5) return { code: -32000, message: 'provider refused' };
      return {
        sql: GOLD_SQL,
        columns: ['name'],
        rows: [{ name: 'Alice' }, { name: 'Bob' }],
        attempts: 1,
        schemaSource: source,
        schemaTables: 1,
      };
    };
    let callIndex = 0;
    const reading = await readCatalogArm(optionsOf(corpus, { concurrency: 1 }), {
      provider: fixedProvider(GOLD_SQL).provider,
      oracle: FIXED_ORACLE,
      ask,
      openRunner: (db, maxRows) => openLocalRunner(corpus, db, maxRows),
    });
    expect(reading.cases).toHaveLength(6);
    const errors = reading.cases.filter((entry) => entry.reason === 'error');
    expect(errors.map((entry) => entry.error)).toEqual([
      'first call threw',
      'a string throw',
      'provider refused',
    ]);
    expect(reading.arms.find((arm) => arm.arm === 'catalog')?.observedSources).toEqual({ server: 1 });
    expect(reading.arms.find((arm) => arm.arm === 'corpus')?.observedSources).toEqual({ caller: 2 });
  });

  it('excludes gold statements that fail, naming an unknown error when the oracle is silent', async () => {
    const corpus = makeCorpus([
      question({ question_id: 1 }),
      question({ question_id: 2 }),
      question({ question_id: 3 }),
    ]);
    oracleCalls = 0;
    const reading = await readCatalogArm(optionsOf(corpus), {
      provider: fixedProvider(GOLD_SQL).provider,
      oracle: {
        run: async (db, sql) => {
          if (sql === GOLD_SQL && db === 'shop') {
            // Question ids are not passed to the oracle, so count by call order.
            oracleCalls += 1;
            if (oracleCalls === 1) return { ok: false, columns: [], rows: [], ms: 0, error: 'syntax' };
            if (oracleCalls === 2) return { ok: false, columns: [], rows: [], ms: 0 };
          }
          return { ok: true, columns: ['name'], rows: GOLD_ROWS, ms: 0 };
        },
      },
      openRunner: (db, maxRows) => openLocalRunner(corpus, db, maxRows),
    });
    expect(reading.evaluated).toBe(1);
    expect(reading.excluded).toEqual([
      { id: 1, db: 'shop', error: 'syntax' },
      { id: 2, db: 'shop', error: 'unknown' },
    ]);
  });

  it('refuses a selection in which no gold statement ran', async () => {
    const corpus = makeCorpus([question({ question_id: 1 })]);
    await expect(
      readCatalogArm(optionsOf(corpus), {
        provider: fixedProvider(GOLD_SQL).provider,
        oracle: { run: async () => ({ ok: false, columns: [], rows: [], ms: 0, error: 'broken' }) },
        openRunner: (db, maxRows) => openLocalRunner(corpus, db, maxRows),
      }),
    ).rejects.toThrow(/no question was evaluated/);
  });

  it('refuses a database whose table definition the corpus file does not name', async () => {
    const corpus = makeCorpus([question({ question_id: 1 })], { tables: [] });
    await expect(
      readCatalogArm(optionsOf(corpus), {
        provider: fixedProvider(GOLD_SQL).provider,
        oracle: FIXED_ORACLE,
        openRunner: (db, maxRows) => openLocalRunner(corpus, db, maxRows),
      }),
    ).rejects.toThrow(/no table definition for database 'shop'/);
  });
});

describe('oracleEngine and openOracleRunner', () => {
  const okOracle = {
    run: async () => ({ ok: true, columns: ['name', 'age'], rows: [['Alice', 30], ['Bob', 25]], ms: 1 }),
  };

  it('runs statements through the oracle and shapes rows as records', async () => {
    const engine = oracleEngine(okOracle, 'shop');
    expect(engine.id).toBe('oracle');
    expect(engine.dialect).toBe('sqlite');
    expect(engine.streaming).toBe(false);
    const result = await engine.run('SELECT name, age FROM singer');
    expect(result).toEqual({
      columns: ['name', 'age'],
      rows: [
        { name: 'Alice', age: 30 },
        { name: 'Bob', age: 25 },
      ],
    });
    await expect(engine.close()).resolves.toBeUndefined();
  });

  it('throws the oracle error message, and a fallback when it named none', async () => {
    const named = oracleEngine(
      { run: async () => ({ ok: false, columns: [], rows: [], ms: 0, error: 'OperationalError: interrupted' }) },
      'shop',
    );
    await expect(named.run('SELECT huge FROM big')).rejects.toThrow('OperationalError: interrupted');
    const silent = oracleEngine({ run: async () => ({ ok: false, columns: [], rows: [], ms: 0 }) }, 'shop');
    await expect(silent.run('SELECT huge FROM big')).rejects.toThrow('statement failed');
  });

  it('exposes the runner at the arm’s row cap through the oracle', async () => {
    const runner = openOracleRunner(okOracle, 'shop', 250);
    try {
      expect(runner.capabilities).toMatchObject({ engine: 'oracle', dialect: 'sqlite', maxRows: 250 });
      const result = await runner.sql('SELECT name, age FROM singer', { limit: 1 });
      expect(result.columns).toEqual(['name', 'age']);
      expect(result.rows).toEqual([{ name: 'Alice', age: 30 }]);
      expect(result.truncated).toBe(true);
    } finally {
      await runner.close();
    }
  });
});

describe('describeReading', () => {
  it('prints both arms, the pair, the sign of the delta and the verdict', () => {
    const reading = {
      corpus: CATALOG_CORPUS,
      split: 'minidev',
      model: 'm',
      maxRows: 100,
      rows: 2,
      repeats: 0,
      digest: 'abcd',
      questions: 2,
      evaluated: 2,
      excluded: [],
      arms: ARMS.map((arm) => ({
        arm,
        expectedSource: EXPECTED_SOURCE[arm],
        observedSources: { [EXPECTED_SOURCE[arm]]: 2 },
        total: 2,
        passed: arm === 'corpus' ? 2 : 1,
        strictPassed: 1,
        accuracy: arm === 'corpus' ? 1 : 0.5,
        wilson: { low: 0.1, high: 0.9 },
        calls: 2,
        tokens: { prompt: 1, completion: 1, cached: 0, unbilled: 0 },
      })),
      paired: {
        onlyCatalog: 0,
        onlyCorpus: 1,
        both: 1,
        neither: 0,
        total: 2,
        discordant: 1,
        deltaPp: -1.5,
        p: 1,
      },
      verdict: 'catalog-sufficient-or-indistinguishable',
      preregistration: PREREGISTRATION,
      cases: [],
    } satisfies CatalogReading;
    const lines = describeReading(reading);
    expect(lines.join('\n')).toContain('catalog-sufficient-or-indistinguishable');
    expect(lines.join('\n')).toContain('-1.50pp');
    expect(lines.join('\n')).toContain('schemaSource={"server":2}');
  });
});

describe('main', () => {
  it('refuses to run without a key when no provider is injected', async () => {
    const corpus = makeCorpus([question({ question_id: 1 })]);
    const code = await main(
      ['--tables', corpus.tables, '--questions', corpus.questions, '--descriptions', corpus.descriptions, '--databases', corpus.databases, '--out', corpus.out],
      {},
      { log: () => {} },
    );
    expect(code).toBe(2);
  });

  it('writes the artifact and prints the reading with injected seams', async () => {
    const corpus = makeCorpus([question({ question_id: 1 })]);
    const lines: string[] = [];
    const model = fixedProvider(GOLD_SQL);
    const code = await main(
      [
        '--tables', corpus.tables,
        '--questions', corpus.questions,
        '--descriptions', corpus.descriptions,
        '--databases', corpus.databases,
        '--out', corpus.out,
        '--model', 'arg-model',
      ],
      { DEEPSEEK_API_KEY: 'k', LLM_BASE_URL: 'http://x/v1', LLM_MODEL: 'env-model' },
      {
        provider: model.provider,
        oracle: FIXED_ORACLE,
        log: (line) => lines.push(line),
        openRunner: (db, maxRows) => openLocalRunner(corpus, db, maxRows),
        ask: async (_context, args) => ({
          sql: GOLD_SQL,
          columns: ['name'],
          rows: [{ name: 'Alice' }, { name: 'Bob' }],
          attempts: 1,
          schemaSource: args.schema === undefined ? 'server' : 'caller',
          schemaTables: 1,
        }),
      },
    );
    expect(code).toBe(0);
    const reading = JSON.parse(readFileSync(corpus.out, 'utf8')) as CatalogReading;
    expect(reading.model).toBe('env-model');
    expect(reading.verdict).toBe('catalog-sufficient-or-indistinguishable');
    expect(lines.at(-1)).toContain('verdict:');
    expect(model.calls()).toBe(0);
  });

  it('constructs an HTTP provider from the environment when none is injected', async () => {
    const corpus = makeCorpus([question({ question_id: 1 })]);
    const code = await main(
      [
        '--tables', corpus.tables,
        '--questions', corpus.questions,
        '--descriptions', corpus.descriptions,
        '--databases', corpus.databases,
        '--out', corpus.out,
      ],
      { LLM_API_KEY: 'k', LLM_BASE_URL: 'http://127.0.0.1:9/v1' },
      {
        oracle: FIXED_ORACLE,
        log: () => {},
        ask: async (_context, args) => ({
          sql: GOLD_SQL,
          columns: ['name'],
          rows: [{ name: 'Alice' }, { name: 'Bob' }],
          attempts: 1,
          schemaSource: args.schema === undefined ? 'server' : 'caller',
          schemaTables: 1,
        }),
      },
    );
    expect(code).toBe(0);
  });

  it('uses the real oracle and the default output stream when told nothing else', async () => {
    const corpus = makeCorpus([question({ question_id: 1 })]);
    const model = fixedProvider(GOLD_SQL);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await main(
        [
          '--tables', corpus.tables,
          '--questions', corpus.questions,
          '--descriptions', corpus.descriptions,
          '--databases', corpus.databases,
          '--oracle', resolve('eval/bird/oracle.py'),
          '--out', corpus.out,
          '--model', 'arg-model',
        ],
        { LLM_API_KEY: 'k' },
        { provider: model.provider },
      );
      expect(code).toBe(0);
      expect(spy).toHaveBeenCalled();
      const reading = JSON.parse(readFileSync(corpus.out, 'utf8')) as CatalogReading;
      expect(reading.model).toBe('arg-model');
      expect(reading.evaluated).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});
