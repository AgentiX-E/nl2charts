import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { createMicrogliaBridge } from './fixtures/microglia/bridge.js';
import type { MicrogliaBridge } from './fixtures/microglia/bridge.js';
import {
  P1_BAR_NET_WINS,
  SEMANTIC_FAILURE_IDS,
  VISIBLE_FAILURE_IDS,
  casesOf,
  judgeCase,
  liveHooks,
  loadSchemasFor,
  loadTrainSchemas,
  main,
  openLiveMemory,
  oracleExecutor,
  pairedSummary,
  parseArgs,
  runHostRepair,
  runLivePair,
  runSemanticCase,
  runTrainWarmup,
  runWarmupCase,
  semanticFeedbackOf,
  trainCasesOf,
  trainExecutor,
  warmBindingStore,
  type LiveCase,
  type LiveCaseResult,
  type LiveExecutor,
  type LiveHooks,
  type LiveMicrogliaHost,
} from '../eval/bird/microglia-live.js';
import type { BirdQuestion } from '../eval/bird/data.js';
import { ARMS } from '../eval/bird/run.js';

const MICROGLIA_PACKAGE = process.env.MICROGLIA_PACKAGE ?? resolve(process.cwd(), '../microglia/packages/microglia');
const ORACLE_SCRIPT = resolve(process.cwd(), 'eval/bird/oracle.py');
const ARM = ARMS.find((candidate) => candidate.name === 'macsql-prompt');
if (ARM === undefined) throw new Error('test fixture: macsql-prompt arm is missing');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bird-microglia-live-'));
  tempDirs.push(dir);
  return dir;
}

const tiny = {
  db_id: 'shop',
  table_names: ['orders'],
  table_names_original: ['orders'],
  column_names_readable: [
    [-1, '*'],
    [0, 'order id'],
    [0, 'amount'],
  ],
  column_names_original: [
    [-1, '*'],
    [0, 'id'],
    [0, 'amount'],
  ],
  column_types: ['number', 'number', 'number'],
  foreign_keys: [],
};

function writeMiniDataset(dir: string): string {
  const data = join(dir, 'dev_20240627');
  mkdirSync(join(data, 'dev_databases', 'shop', 'database_description'), { recursive: true });
  writeFileSync(
    join(data, 'dev_tables.json'),
    JSON.stringify([
      {
        db_id: 'shop',
        table_names: tiny.table_names,
        table_names_original: tiny.table_names_original,
        column_names: tiny.column_names_readable.map((entry, index) => [entry[0], tiny.column_names_original[index]?.[1]]),
        column_names_original: tiny.column_names_original,
        column_types: tiny.column_types,
        foreign_keys: tiny.foreign_keys,
      },
    ]),
  );
  writeFileSync(
    join(data, 'dev_databases', 'shop', 'database_description', 'orders.csv'),
    'original_column_name,column_name,column_description,data_format,value_description\nid,order id,identifier,number,unique key\namount,amount,total,number,\n',
  );
  const database = new DatabaseSync(join(data, 'dev_databases', 'shop', 'shop.sqlite'));
  try {
    database.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, amount REAL)');
    database.exec('INSERT INTO orders (id, amount) VALUES (1, 12.5), (2, 7.5)');
  } finally {
    database.close();
  }
  return data;
}

function sqliteExecutor(data: string): LiveExecutor & { closed: () => boolean } {
  const database = new DatabaseSync(join(data, 'dev_databases', 'shop', 'shop.sqlite'), { readOnly: true });
  let closed = false;
  return {
    run: async (_db, sql) => {
      try {
        const statement = database.prepare(sql);
        const rows = (statement.all() as Record<string, unknown>[]).map((row) => Object.values(row));
        return { ok: true, rows };
      } catch (error) {
        return { ok: false, rows: [], error: (error as Error).message, errorName: 'SQLITE_ERROR' };
      }
    },
    close: async () => {
      closed = true;
      database.close();
    },
    closed: () => closed,
  };
}

const volatileUsage = { promptTokens: 1000, completionTokens: 100, cachedPromptTokens: 0 };

function scriptedProvider(): LlmProvider {
  return {
    id: 'scripted',
    model: 'scripted',
    complete: async (request) => {
      const text = request.messages.map((message) => message.content).join('\n');
      if (text.includes('provider explodes')) throw new Error('scripted provider failure');
      if (text.includes('never repairs')) {
        return { text: 'SELECT missing FROM orders', model: 'scripted', usage: volatileUsage };
      }
      const repair = text.includes('no such column') || request.messages.some((message) => message.role === 'assistant');
      return {
        text: repair ? 'SELECT id FROM orders ORDER BY id' : 'SELECT missing FROM orders',
        model: 'scripted',
        usage: volatileUsage,
      };
    },
  };
}

function validProvider(): LlmProvider {
  return {
    id: 'scripted',
    model: 'scripted',
    complete: async () => ({
      text: 'SELECT id FROM orders ORDER BY id',
      model: 'scripted',
      usage: volatileUsage,
    }),
  };
}

const QUESTION_TEXT: Record<string, string> = {
  '1': 'List the order ids?',
  '2': 'List the order ids again?',
  '3': 'never repairs this question?',
  '4': 'provider explodes here?',
  '1452': 'List the order ids?',
  '99': 'bad gold?',
  '15': 'List the order amounts?',
};

/**
 * A provider whose first answer is the given statement and whose host-repair answer is the
 * second (or the same when omitted). The repair call is recognised by the assistant turn the
 * host puts before its feedback message, matching the host-owned repair shape.
 */
function semanticProvider(
  first: string,
  repair: string = 'SELECT id FROM orders ORDER BY id',
  options: { readonly throwOnRepair?: boolean; readonly seen?: string[] } = {},
): LlmProvider {
  return {
    id: 'semantic-scripted',
    model: 'scripted',
    complete: async (request) => {
      const repairTurn = request.messages.some((message) => message.role === 'assistant');
      options.seen?.push(request.messages.map((message) => message.content).join('\n'));
      if (repairTurn) {
        if (options.throwOnRepair === true) throw new Error('repair endpoint down');
        return { text: repair, model: 'scripted', usage: volatileUsage };
      }
      return { text: first, model: 'scripted', usage: volatileUsage };
    },
  };
}

function questionRow(id: string, gold = 'SELECT id FROM orders ORDER BY id'): BirdQuestion {
  return {
    question_id: Number(id),
    db_id: 'shop',
    question: QUESTION_TEXT[id] ?? 'List the order ids?',
    evidence: 'none',
    SQL: gold,
    difficulty: 'simple',
  };
}

function writeDevQuestions(data: string, rows: readonly BirdQuestion[]): void {
  writeFileSync(join(data, 'dev.json'), JSON.stringify(rows));
}

function baseArgs(data: string, out: string, extra: readonly string[] = []): string[] {
  return ['--data', data, '--out', out, '--oracle', ORACLE_SCRIPT, '--database-root', join(data, 'dev_databases'), '--package', MICROGLIA_PACKAGE, ...extra];
}

interface RunHooksOptions {
  readonly executor?: (data: string) => LiveExecutor;
  readonly provider?: () => LlmProvider;
}

function testHooks(data: string, options: RunHooksOptions = {}): LiveHooks {
  return {
    createProvider: (() => (options.provider ?? scriptedProvider)()) as unknown as LiveHooks['createProvider'],
    createExecutor: (() => (options.executor ?? sqliteExecutor)(data)) as unknown as LiveHooks['createExecutor'],
    openMemory: openLiveMemory,
  };
}

describe('bird microglia live helpers', () => {
  it('keeps the visible-failure slice frozen at the 24 callback-visible failures', () => {
    expect(VISIBLE_FAILURE_IDS).toHaveLength(24);
    expect(new Set(VISIBLE_FAILURE_IDS).size).toBe(24);
    expect(VISIBLE_FAILURE_IDS).toContain(960);
  });

  it('maps requested questions to live cases in id order and keeps all when no ids are given', () => {
    const questions = [questionRow('2'), questionRow('1'), questionRow('3')];
    expect(casesOf(questions, [2, 1]).map((entry) => entry.id)).toEqual(['1', '2']);
    expect(casesOf(questions, undefined).map((entry) => entry.id)).toEqual(['1', '2', '3']);
    expect(casesOf(questions, [7])).toEqual([]);
    expect(casesOf(questions, [1])[0]).toMatchObject({ db: 'shop', evidence: 'none', goldSql: 'SELECT id FROM orders ORDER BY id' });
  });

  it('builds schema cards from the split and refuses an unknown database', () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const schemas = loadSchemasFor(data, ['shop']);
    expect(schemas.get('shop')?.[0]?.table).toBe('orders');
    expect(schemas.get('shop')?.[0]?.columns.map((column) => column.name)).toEqual(['id', 'amount']);
    expect(() => loadSchemasFor(data, ['missing'])).toThrow(/no entry for missing/);
  });

  it('executes through the oracle and reports errors without throwing', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const executor = oracleExecutor(ORACLE_SCRIPT, join(data, 'dev_databases'));
    try {
      const ok = await executor.run('shop', 'SELECT COUNT(*) FROM orders');
      expect(ok.ok).toBe(true);
      expect(ok.rows).toEqual([[2]]);
      const failed = await executor.run('shop', 'SELECT nope FROM orders');
      expect(failed.ok).toBe(false);
      expect(failed.error).toMatch(/no such column/);
      expect(failed.errorName).toBeDefined();
    } finally {
      await executor.close();
    }
  });

  it('opens the linked package over a store directory and returns a host', async () => {
    const dir = fixtureDir();
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-live', join(dir, 'store'));
    expect(typeof memory.host.recall).toBe('function');
    expect(typeof memory.host.openTask).toBe('function');
    expect(typeof memory.host.distill).toBe('function');
    await memory.close();
  });

  it('parses the CLI with defaults, overrides and refusals', () => {
    const minimal = parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr']);
    expect(minimal).toMatchObject({
      dataDir: 'd',
      out: 'o',
      oracleScript: 'os',
      databaseRoot: 'dr',
      slice: 'probe',
      warmup: 'synthetic',
      limit: 0,
      ceilingYuan: 0.25,
      distillEvery: 200,
      concurrency: 1,
      trainLimit: 0,
      model: 'deepseek-chat',
      namespace: 'nl2charts-bird',
      keyEnv: 'DEEPSEEK_API_KEY',
    });
    expect(minimal.storeDir).toBeUndefined();
    const full = parseArgs([
      '--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr',
      '--slice', 'all', '--warmup', 'train', '--limit', '5', '--ceiling', '1.5', '--distill-every', '10', '--concurrency', '4',
      '--train', 't', '--train-limit', '3',
      '--package', 'p', '--namespace', 'n', '--model', 'm', '--base-url', 'u', '--key-env', 'K', '--store', 's',
    ]);
    expect(full).toMatchObject({
      slice: 'all',
      warmup: 'train',
      trainDir: 't',
      trainLimit: 3,
      limit: 5,
      ceilingYuan: 1.5,
      distillEvery: 10,
      concurrency: 4,
      packageDir: 'p',
      namespace: 'n',
      model: 'm',
      baseUrl: 'u',
      keyEnv: 'K',
      storeDir: 's',
    });
    expect(() => parseArgs(['--data'])).toThrow(/every flag needs a value/);
    expect(() => parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--slice', 'x'])).toThrow(/unknown slice/);
    expect(() => parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--warmup', 'x'])).toThrow(/unknown warmup/);
    expect(() => parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--limit', '-1'])).toThrow(/bad limit/);
    expect(() => parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--ceiling', '0'])).toThrow(/ceiling must be/);
    expect(() => parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--distill-every', '0'])).toThrow(/distill-every must be/);
    expect(() => parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--concurrency', '0'])).toThrow(/concurrency must be/);
    expect(() => parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--train-limit', '-1'])).toThrow(/bad train-limit/);
    expect(parseArgs(['--data', 'd', '--out', 'o', '--oracle', 'os', '--database-root', 'dr', '--warmup', 'train']).trainDir).toBeUndefined();
    expect(() => parseArgs(['--data', 'd', '--oracle', 'os', '--database-root', 'dr'])).toThrow(/--out <path> is required/);
  });

  it('tallies the four paired quadrants and prices the empty design at zero', () => {
    const rows: LiveCaseResult[] = [
      { id: '1', controlPassed: true, memoryPassed: true, repairs: 0, packs: 0 },
      { id: '2', controlPassed: true, memoryPassed: false, repairs: 0, packs: 0 },
      { id: '3', controlPassed: false, memoryPassed: true, repairs: 1, packs: 1 },
      { id: '4', controlPassed: false, memoryPassed: true, repairs: 1, packs: 1 },
      { id: '5', controlPassed: false, memoryPassed: false, repairs: 1, packs: 0 },
    ];
    const tally = pairedSummary(rows);
    expect(tally).toMatchObject({
      onlyControl: 1,
      onlyMemory: 2,
      netWins: 1,
      controlCorrect: 2,
      memoryCorrect: 3,
    });
    expect(tally.deltaPp).toBeCloseTo(20);
    expect(tally.p).toBeGreaterThan(0);
    expect(pairedSummary([])).toMatchObject({ netWins: 0, deltaPp: 0, p: 1 });
  });

  it('judges a statement with the official tuple rule and refuses an empty one', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const executor = sqliteExecutor(data);
    const entry: LiveCase = { id: '1', db: 'shop', question: 'q', evidence: '', goldSql: 'SELECT id FROM orders ORDER BY id' };
    const gold = [[1], [2]];
    expect(await judgeCase(executor, entry, gold, '')).toBe(false);
    expect(await judgeCase(executor, entry, gold, 'SELECT id FROM orders ORDER BY id')).toBe(true);
    expect(await judgeCase(executor, entry, gold, 'SELECT id FROM orders WHERE id = 1')).toBe(false);
    expect(await judgeCase(executor, entry, gold, 'SELECT nope FROM orders')).toBe(false);
    await executor.close();
  });

  it('exposes the real hooks as plain references', () => {
    const hooks = liveHooks();
    expect(typeof hooks.createProvider).toBe('function');
    expect(typeof hooks.createExecutor).toBe('function');
    expect(typeof hooks.openMemory).toBe('function');
  });

  it('warms a store with binding outcomes without any model call', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-warm', join(dir, 'store'));
    try {
      const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: 'deepseek-chat' });
      await warmBindingStore({ microglia: memory.host, bridge, arm: ARM, traces: 9 });
      const recall = await memory.host.recall({ task: 'bird-sql', text: 'binding repair', scope: { reasonCode: 'binding' } });
      expect((recall as { rendered?: string }).rendered ?? '').toContain('binding');
      void data;
    } finally {
      await memory.close();
    }
  });
});

describe('running the live pairing', () => {
  it('runs the CLI on a fixture, records both arms, excludes broken gold and tears down', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    writeDevQuestions(data, [questionRow('1'), questionRow('2'), questionRow('3'), questionRow('4'), questionRow('99', 'SELECT nope FROM orders')]);
    const out = join(dir, 'report.json');
    const store = join(dir, 'store');
    const hooks = testHooks(data);
    const code = await main(
      baseArgs(data, out, ['--slice', 'all', '--warmup', 'synthetic', '--distill-every', '1', '--ceiling', '5', '--store', store]),
      { DEEPSEEK_API_KEY: 'k' },
      hooks,
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      kind: string;
      mode: string;
      total: number;
      excluded: number;
      arms: {
        control: { correct: number; calls: number; promptTokens: number; repairs: number; packs: number };
        memory: { correct: number; calls: number; promptTokens: number; repairs: number; packs: number };
      };
      paired: { onlyMemory: number; netWins: number; deltaPp: number; p: number };
      billYuan: number;
      bar: { reached: boolean };
      cases: LiveCaseResult[];
    };
    expect(report.kind).toBe('bird-microglia-live-pair');
    expect(report.mode).toBe('pair');
    expect(report.total).toBe(4);
    expect(report.excluded).toBe(1);
    expect(report.arms.control.correct).toBe(0);
    expect(report.arms.memory.correct).toBe(2);
    expect(report.arms.memory.packs).toBeGreaterThan(0);
    expect(report.arms.memory.repairs).toBeGreaterThan(0);
    expect(report.arms.control.calls).toBe(4);
    expect(report.arms.memory.calls).toBeGreaterThan(4);
    expect(report.arms.memory.promptTokens).toBeGreaterThan(0);
    expect(report.paired.onlyMemory).toBe(2);
    expect(report.paired.netWins).toBe(2);
    expect(report.paired.deltaPp).toBeCloseTo(50);
    expect(report.billYuan).toBeGreaterThan(0);
    expect(report.bar.reached).toBe(false);
    expect(report.cases.map((entry) => entry.id)).toEqual(['1', '2', '3', '4']);
  });

  it('removes a temporary store when no store directory was given, and honours a limit', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    writeDevQuestions(data, [questionRow('1'), questionRow('2')]);
    const out = join(dir, 'out', 'report.json');
    const hooks = testHooks(data);
    const code = await main(
      baseArgs(data, out, ['--slice', 'all', '--limit', '1', '--warmup', 'none', '--ceiling', '5', '--distill-every', '10']),
      { DEEPSEEK_API_KEY: 'k' },
      hooks,
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { total: number; mode: string };
    expect(report.total).toBe(1);
    expect(report.mode).toBe('pair');
  });

  it('runs the frozen visible-failure slice in probe mode', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    writeDevQuestions(data, [questionRow('1'), questionRow('1452'), questionRow('2')]);
    const out = join(dir, 'report.json');
    const hooks = testHooks(data);
    await expect(
      main(baseArgs(data, out, ['--warmup', 'synthetic', '--ceiling', '5']), { DEEPSEEK_API_KEY: 'k' }, hooks),
    ).resolves.toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { total: number; mode: string; arms: { memory: { packs: number } } };
    expect(report.total).toBe(1);
    expect(report.mode).toBe('probe');
    expect(report.arms.memory.packs).toBeGreaterThan(0);
  });

  it('refuses missing questions, a missing package and an unset key', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const out = join(dir, 'report.json');
    const hooks = testHooks(data);
    await expect(main(baseArgs(data, out), { DEEPSEEK_API_KEY: 'k' }, hooks)).rejects.toThrow(/no questions at/);
    writeDevQuestions(data, [questionRow('1')]);
    await expect(
      main(baseArgs(data, out, ['--package', join(dir, 'no-package')]), { DEEPSEEK_API_KEY: 'k' }, hooks),
    ).rejects.toThrow(/no microglia package/);
    await expect(main(baseArgs(data, out), {}, hooks)).rejects.toThrow(/DEEPSEEK_API_KEY is not set/);
  });

  it('refuses an unpriced model, a missing schema and a ceiling breach', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const schemas = loadSchemasFor(data, ['shop']);
    const executor = sqliteExecutor(data);
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-run', join(dir, 'store'));
    const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: 'deepseek-chat' });
    const entry: LiveCase = { id: '1', db: 'shop', question: 'List ids?', evidence: '', goldSql: 'SELECT id FROM orders ORDER BY id' };
    const common = {
      schemas,
      arm: ARM,
      executor,
      bridge,
      distill: () => memory.host.distill(),
      mode: 'pair' as const,
      distillEvery: 10,
    };
    try {
      await expect(
        runLivePair({ ...common, cases: [entry], provider: validProvider(), model: 'no-such-model', ceilingYuan: 5 }),
      ).rejects.toThrow(/no price row/);
      await expect(
        runLivePair({ ...common, cases: [{ ...entry, db: 'missing' }], provider: validProvider(), model: 'deepseek-chat', ceilingYuan: 5 }),
      ).rejects.toThrow(/no schema for missing/);
      await expect(
        runLivePair({ ...common, cases: [entry], provider: validProvider(), model: 'deepseek-chat', ceilingYuan: 0.001 }),
      ).rejects.toThrow(/ceiling exceeded/);
      const report = await runLivePair({ ...common, cases: [entry], provider: validProvider(), model: 'deepseek-chat', ceilingYuan: 5 });
      expect(report.mode).toBe('pair');
      expect(report.arms.control.correct).toBe(1);
      expect(report.arms.memory.correct).toBe(1);
      expect(report.paired.netWins).toBe(0);
      expect(report.bar.reached).toBe(false);
    } finally {
      await memory.close();
      await executor.close();
    }
  });

  it('runs cases concurrently when asked and refuses a zero worker count', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const schemas = loadSchemasFor(data, ['shop']);
    const executor = sqliteExecutor(data);
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-par', join(dir, 'store'));
    const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: 'deepseek-chat' });
    const entries: LiveCase[] = ['1', '2', '3'].map((id) => ({
      id,
      db: 'shop',
      question: 'List the order ids?',
      evidence: '',
      goldSql: 'SELECT id FROM orders ORDER BY id',
    }));
    const common = {
      schemas,
      arm: ARM,
      executor,
      bridge,
      distill: () => memory.host.distill(),
      mode: 'pair' as const,
      distillEvery: 2,
    };
    try {
      await expect(
        runLivePair({ ...common, cases: entries, provider: validProvider(), model: 'deepseek-chat', ceilingYuan: 5, concurrency: 0 }),
      ).rejects.toThrow(/concurrency must be/);
      const report = await runLivePair({
        ...common,
        cases: entries,
        provider: validProvider(),
        model: 'deepseek-chat',
        ceilingYuan: 5,
        concurrency: 3,
      });
      expect(report.cases.map((entry) => entry.id)).toEqual(['1', '2', '3']);
      expect(report.arms.memory.correct).toBe(3);
    } finally {
      await memory.close();
      await executor.close();
    }
  });

  it('records a terminal failure on both arms without throwing out of the run', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    writeDevQuestions(data, [questionRow('3')]);
    const out = join(dir, 'report.json');
    // The provider always returns a failing statement; the memory arm exhausts its one repair and fails.
    let closed = false;
    const base = sqliteExecutor(data);
    const hooks: LiveHooks = {
      createProvider: (() => scriptedProvider()) as unknown as LiveHooks['createProvider'],
      createExecutor: (() => ({
        run: base.run,
        close: async () => {
          await base.close();
          closed = true;
        },
      })) as unknown as LiveHooks['createExecutor'],
      openMemory: openLiveMemory,
    };
    const code = await main(baseArgs(data, out, ['--slice', 'all', '--warmup', 'none', '--ceiling', '5']), { DEEPSEEK_API_KEY: 'k' }, hooks);
    expect(code).toBe(0);
    expect(closed).toBe(true);
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      arms: { control: { correct: number; repairs: number; packs: number }; memory: { correct: number; repairs: number } };
    };
    expect(report.arms.control.correct).toBe(0);
    expect(report.arms.memory.correct).toBe(0);
    expect(report.arms.memory.repairs).toBe(1);
    expect(report.arms.control.repairs).toBe(0);
    expect(report.arms.control.packs).toBe(0);
  });

  it('maps train questions, builds train schemas and executes on an empty in-memory schema', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const trainDir = join(dir, 'train');
    mkdirSync(trainDir, { recursive: true });
    const tablesFile = join(trainDir, 'train_tables.json');
    writeFileSync(tablesFile, readFileSync(join(data, 'dev_tables.json'), 'utf8'));
    const questions: BirdQuestion[] = [questionRow('1'), questionRow('2')];
    const cases = trainCasesOf(questions);
    expect(cases).toEqual([
      { id: '1', db: 'shop', question: 'List the order ids?', evidence: 'none' },
      { id: '2', db: 'shop', question: 'List the order ids again?', evidence: 'none' },
    ]);
    expect(trainCasesOf([{ ...(questionRow('1') as unknown as Record<string, unknown>), question_id: undefined } as unknown as BirdQuestion])[0]?.id).toBe('0');
    expect(loadTrainSchemas(tablesFile, ['shop']).get('shop')?.[0]?.table).toBe('orders');
    expect(() => loadTrainSchemas(tablesFile, ['missing'])).toThrow(/no entry for missing/);
    const executor = trainExecutor(tablesFile, ['shop', 'shop']);
    try {
      expect(await executor.run('shop', 'SELECT id FROM orders')).toEqual({ ok: true, rows: [] });
      const failed = await executor.run('shop', 'SELECT nope FROM orders');
      expect(failed.ok).toBe(false);
      expect(failed.error).toMatch(/no such column/);
      expect(failed.errorName).toBe('SQLITE_ERROR');
      const missing = await executor.run('other', 'SELECT 1');
      expect(missing.ok).toBe(false);
      expect(missing.errorName).toBe('UNKNOWN_DB');
    } finally {
      await executor.close();
    }
    expect(() => trainExecutor(tablesFile, ['missing'])).toThrow(/no entry for missing/);
    const oddFile = join(trainDir, 'odd_tables.json');
    writeFileSync(
      oddFile,
      JSON.stringify([
        {
          db_id: 'odd',
          table_names: ['ghost'],
          table_names_original: ['ghost'],
          column_names: [[-1, '*']],
          column_names_original: [[-1, '*']],
          column_types: [],
          foreign_keys: [],
        },
      ]),
    );
    expect(loadTrainSchemas(oddFile, ['odd']).get('odd')?.[0]?.table).toBe('ghost');
    const odd = trainExecutor(oddFile, ['odd']);
    try {
      expect(await odd.run('odd', 'SELECT _empty FROM ghost')).toEqual({ ok: true, rows: [] });
    } finally {
      await odd.close();
    }
  });

  it('warm-up cases handle missing evidence, non-numeric ids, pack delivery and terminal failures', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const trainDir = join(dir, 'train');
    mkdirSync(trainDir, { recursive: true });
    const tablesFile = join(trainDir, 'train_tables.json');
    writeFileSync(tablesFile, readFileSync(join(data, 'dev_tables.json'), 'utf8'));
    const schemas = loadTrainSchemas(tablesFile, ['shop']);
    const schema = schemas.get('shop') as NonNullable<ReturnType<typeof schemas.get>>;
    const noEvidence = { ...questionRow('1'), evidence: undefined } as unknown as BirdQuestion;
    expect(trainCasesOf([noEvidence])[0]?.evidence).toBe('');
    const executor: LiveExecutor = {
      run: async (_db, sql) =>
        sql.includes('missing') ? { ok: false, rows: [] } : { ok: true, rows: [[1]] },
      close: async () => undefined,
    };
    let packs = 0;
    let repairs = 0;
    const bridge = {
      observability: {},
      onTraceStart: () => undefined,
      recallOnFailure: async () => 'pack text',
      record: async () => undefined,
      flush: async () => undefined,
    } as unknown as MicrogliaBridge;
    const provider: LlmProvider = {
      id: 'scripted',
      model: 'scripted',
      complete: async (request) => ({
        text: request.messages.some((message) => message.role === 'assistant')
          ? 'SELECT id FROM orders ORDER BY id'
          : 'SELECT missing FROM orders',
        model: 'scripted',
      }),
    };
    await runWarmupCase({
      provider,
      executor,
      arm: ARM,
      case: { id: 'not-a-number', db: 'shop', question: 'List ids?', evidence: '' },
      schema,
      bridge,
      onRepair: () => {
        repairs += 1;
      },
      onPack: () => {
        packs += 1;
      },
    });
    expect(repairs).toBe(1);
    expect(packs).toBe(1);
    const failing: LlmProvider = {
      id: 'scripted',
      model: 'scripted',
      complete: async () => ({ text: 'SELECT missing FROM orders', model: 'scripted' }),
    };
    await expect(
      runWarmupCase({
        provider: failing,
        executor,
        arm: ARM,
        case: { id: '1', db: 'shop', question: 'List ids?', evidence: '' },
        schema,
        bridge,
      }),
    ).resolves.toBeUndefined();
  });

  it('warms a store on train cases, counts repairs and enforces the ceiling', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const trainDir = join(dir, 'train');
    mkdirSync(trainDir, { recursive: true });
    const tablesFile = join(trainDir, 'train_tables.json');
    writeFileSync(tablesFile, readFileSync(join(data, 'dev_tables.json'), 'utf8'));
    const cases = trainCasesOf([questionRow('1'), questionRow('2')]);
    const schemas = loadTrainSchemas(tablesFile, ['shop']);
    const executor = trainExecutor(tablesFile, ['shop']);
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-train', join(dir, 'store'));
    const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: 'deepseek-chat' });
    const common = {
      schemas,
      arm: ARM,
      executor,
      bridge,
      distill: () => memory.host.distill(),
      model: 'deepseek-chat',
    };
    try {
      await expect(
        runTrainWarmup({ ...common, cases, provider: scriptedProvider(), model: 'no-such-model', ceilingYuan: 5 }),
      ).rejects.toThrow(/no price row/);
      await expect(
        runTrainWarmup({ ...common, cases, provider: scriptedProvider(), ceilingYuan: 5, concurrency: 0 }),
      ).rejects.toThrow(/concurrency must be/);
      await expect(
        runTrainWarmup({
          ...common,
          cases: [{ id: '1', db: 'missing', question: 'q', evidence: '' }],
          provider: scriptedProvider(),
          ceilingYuan: 5,
        }),
      ).rejects.toThrow(/no schema for missing/);
      await expect(
        runTrainWarmup({ ...common, cases, provider: scriptedProvider(), ceilingYuan: 0.0001 }),
      ).rejects.toThrow(/ceiling exceeded/);
      const summary = await runTrainWarmup({
        ...common,
        cases,
        provider: scriptedProvider(),
        ceilingYuan: 5,
        concurrency: 2,
        distillEvery: 2,
      });
      expect(summary.cases).toBe(2);
      expect(summary.calls).toBeGreaterThanOrEqual(4);
      expect(summary.repairs).toBe(2);
      expect(summary.billYuan).toBeGreaterThan(0);
    } finally {
      await memory.close();
      await executor.close();
    }
  });

  it('runs a train warm-up before the dev pairing and records its bill and needs', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    writeDevQuestions(data, [questionRow('1')]);
    const trainDir = join(dir, 'train');
    mkdirSync(trainDir, { recursive: true });
    writeFileSync(join(trainDir, 'train.json'), JSON.stringify([questionRow('1'), questionRow('2')]));
    writeFileSync(join(trainDir, 'train_tables.json'), readFileSync(join(data, 'dev_tables.json'), 'utf8'));
    const out = join(dir, 'report.json');
    const hooks = testHooks(data);
    await expect(
      main(baseArgs(data, out, ['--slice', 'all', '--warmup', 'train', '--ceiling', '5']), { DEEPSEEK_API_KEY: 'k' }, hooks),
    ).rejects.toThrow(/--train <dir> is required/);
    await expect(
      main(baseArgs(data, out, ['--slice', 'all', '--warmup', 'train', '--train', join(dir, 'none'), '--ceiling', '5']), { DEEPSEEK_API_KEY: 'k' }, hooks),
    ).rejects.toThrow(/no train questions/);
    const noTables = join(dir, 'no-tables');
    mkdirSync(noTables, { recursive: true });
    writeFileSync(join(noTables, 'train.json'), JSON.stringify([questionRow('1')]));
    await expect(
      main(baseArgs(data, out, ['--slice', 'all', '--warmup', 'train', '--train', noTables, '--ceiling', '5']), { DEEPSEEK_API_KEY: 'k' }, hooks),
    ).rejects.toThrow(/no train tables/);
    await expect(
      main(baseArgs(data, out, ['--slice', 'all', '--warmup', 'train', '--train', trainDir, '--ceiling', '5']), { DEEPSEEK_API_KEY: 'k' }, hooks),
    ).resolves.toBe(0);
    await expect(
      main(baseArgs(data, out, ['--slice', 'all', '--warmup', 'train', '--train', trainDir, '--train-limit', '1', '--ceiling', '5']), { DEEPSEEK_API_KEY: 'k' }, hooks),
    ).resolves.toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      total: number;
      billYuan: number;
      warmup: { cases: number; calls: number; billYuan: number; repairs: number };
    };
    expect(report.total).toBe(1);
    expect(report.warmup.cases).toBe(1);
    expect(report.warmup.repairs).toBe(1);
    expect(report.warmup.billYuan).toBeGreaterThan(0);
    expect(report.billYuan).toBeGreaterThan(report.warmup.billYuan);
  });

  it('marks the registered bar reached when sixteen memory-only wins clear the p gate', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const schemas = loadSchemasFor(data, ['shop']);
    const executor = sqliteExecutor(data);
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-bar', join(dir, 'store'));
    const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: 'deepseek-chat' });
    const entries: LiveCase[] = Array.from({ length: 16 }, (_, index) => ({
      id: String(index + 1),
      db: 'shop',
      question: 'List the order ids?',
      evidence: '',
      goldSql: 'SELECT id FROM orders ORDER BY id',
    }));
    try {
      const report = await runLivePair({
        cases: entries,
        schemas,
        provider: scriptedProvider(),
        arm: ARM,
        executor,
        bridge,
        distill: () => memory.host.distill(),
        model: 'deepseek-chat',
        mode: 'pair',
        ceilingYuan: 5,
        distillEvery: 8,
        concurrency: 4,
      });
      expect(report.paired.netWins).toBe(16);
      expect(report.bar.reached).toBe(true);
    } finally {
      await memory.close();
      await executor.close();
    }
  });

  it('exposes a typed host from the opened memory for artifacts', async () => {
    const dir = fixtureDir();
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-host', join(dir, 'store'));
    const host: LiveMicrogliaHost = memory.host;
    expect(typeof host.distill).toBe('function');
    await memory.close();
  });
});

describe('semantic feedback slice and host-owned repair', () => {
  it('keeps the semantic slice frozen at 512 and labels both verifier reasons', () => {
    expect(SEMANTIC_FAILURE_IDS).toHaveLength(512);
    expect(new Set(SEMANTIC_FAILURE_IDS).size).toBe(512);
    expect(SEMANTIC_FAILURE_IDS[0]).toBe(4);
    expect(SEMANTIC_FAILURE_IDS).toContain(1533);
    expect(SEMANTIC_FAILURE_IDS).not.toContain(0);
    expect(P1_BAR_NET_WINS).toBe(20);
    expect(semanticFeedbackOf('values')).toContain('wrong values');
    expect(semanticFeedbackOf('column-count')).toContain('wrong number of columns');
  });

  it('runs a host repair with the verifier sentence and appends a recalled pack only when present', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const executor = sqliteExecutor(data);
    const entry: LiveCase = { id: '1', db: 'shop', question: 'List the order ids?', evidence: 'none', goldSql: 'SELECT id FROM orders ORDER BY id' };
    const schemas = loadSchemasFor(data, ['shop']);
    const schema = schemas.get('shop') as NonNullable<ReturnType<typeof schemas.get>>;
    try {
      const seen: string[] = [];
      const provider = semanticProvider('SELECT amount FROM orders ORDER BY id', 'SELECT id FROM orders ORDER BY id', { seen });
      const without = await runHostRepair({
        provider,
        executor,
        arm: ARM,
        case: entry,
        gold: [[1], [2]],
        schema,
        firstSql: 'SELECT amount FROM orders ORDER BY id',
        reason: 'values',
      });
      expect(without).toEqual({ passed: true, sql: 'SELECT id FROM orders ORDER BY id' });
      expect(seen[0]).toContain('wrong values');
      expect(seen[0]).not.toContain('<microglia-knowledge');
      const pack = '<microglia-knowledge>lesson</microglia-knowledge>';
      const withPack = await runHostRepair({
        provider,
        executor,
        arm: ARM,
        case: entry,
        gold: [[1], [2]],
        schema,
        firstSql: 'SELECT amount FROM orders ORDER BY id',
        reason: 'column-count',
        pack,
      });
      expect(withPack.passed).toBe(true);
      expect(seen[1]).toContain('wrong number of columns');
      expect(seen[1]).toContain(pack);
      const plain = ARMS.find((candidate) => candidate.name === 'names');
      if (plain === undefined) throw new Error('test fixture: names arm is missing');
      const noTemplate = await runHostRepair({
        provider: semanticProvider('SELECT id FROM orders ORDER BY id'),
        executor,
        arm: plain,
        case: entry,
        gold: [[1], [2]],
        schema,
        firstSql: 'SELECT amount FROM orders ORDER BY id',
        reason: 'values',
      });
      expect(noTemplate.passed).toBe(true);
    } finally {
      await executor.close();
    }
  });

  it('scores empty, unsafe, unexecutable, wrong and throwing host repairs false', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const executor = sqliteExecutor(data);
    const entry: LiveCase = { id: '1', db: 'shop', question: 'List the order ids?', evidence: 'none', goldSql: 'SELECT id FROM orders ORDER BY id' };
    const schema = loadSchemasFor(data, ['shop']).get('shop') as NonNullable<ReturnType<ReturnType<typeof loadSchemasFor>['get']>>;
    const repaired = async (provider: LlmProvider) =>
      runHostRepair({
        provider,
        executor,
        arm: ARM,
        case: entry,
        gold: [[1], [2]],
        schema,
        firstSql: 'SELECT id FROM orders ORDER BY id',
        reason: 'values',
      });
    try {
      expect(await repaired(semanticProvider('', ''))).toEqual({ passed: false, sql: '' });
      expect(await repaired(semanticProvider('', 'DELETE FROM orders'))).toEqual({ passed: false, sql: 'DELETE FROM orders' });
      expect(await repaired(semanticProvider('', 'SELECT nope FROM orders'))).toEqual({ passed: false, sql: 'SELECT nope FROM orders' });
      expect(await repaired(semanticProvider('', 'SELECT id FROM orders WHERE id = 1'))).toEqual({
        passed: false,
        sql: 'SELECT id FROM orders WHERE id = 1',
      });
      expect(await repaired(semanticProvider('', '', { throwOnRepair: true }))).toEqual({ passed: false, sql: '' });
    } finally {
      await executor.close();
    }
  });

  it('runs one semantic case on both arms and stops without repair when the first answer executes wrongly or fails', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const executor = sqliteExecutor(data);
    const entry: LiveCase = { id: '1', db: 'shop', question: 'List the order ids?', evidence: 'none', goldSql: 'SELECT id FROM orders ORDER BY id' };
    const schema = loadSchemasFor(data, ['shop']).get('shop') as NonNullable<ReturnType<ReturnType<typeof loadSchemasFor>['get']>>;
    const common = { executor, arm: ARM, case: entry, gold: [[1], [2]], schema } as const;
    try {
      const values = await runSemanticCase({ ...common, provider: semanticProvider('SELECT amount FROM orders ORDER BY id') });
      expect(values).toEqual({ passed: true, repairs: 1, packs: 0, semantic: 'values' });
      const columns = await runSemanticCase({ ...common, provider: semanticProvider('SELECT id, amount FROM orders ORDER BY id') });
      expect(columns).toEqual({ passed: true, repairs: 1, packs: 0, semantic: 'column-count' });
      const firstPass = await runSemanticCase({ ...common, provider: semanticProvider('SELECT id FROM orders ORDER BY id') });
      expect(firstPass).toEqual({ passed: true, repairs: 0, packs: 0 });
      const failedRepair = await runSemanticCase({
        ...common,
        provider: semanticProvider('SELECT amount FROM orders ORDER BY id', 'SELECT amount FROM orders ORDER BY id'),
      });
      expect(failedRepair).toEqual({ passed: false, repairs: 1, packs: 0, semantic: 'values' });
      const executionFailure = await runSemanticCase({ ...common, provider: semanticProvider('SELECT nope FROM orders') });
      expect(executionFailure).toEqual({ passed: false, repairs: 0, packs: 0 });
      const guardFailure = await runSemanticCase({ ...common, provider: semanticProvider('DELETE FROM orders') });
      expect(guardFailure).toEqual({ passed: false, repairs: 0, packs: 0 });
      const silentExecutor: LiveExecutor = {
        run: async () => ({ ok: false, rows: [] }),
        close: async () => undefined,
      };
      const silent = await runSemanticCase({ ...common, provider: semanticProvider('SELECT missing FROM orders'), executor: silentExecutor });
      expect(silent).toEqual({ passed: false, repairs: 0, packs: 0 });
      const namedErrorExecutor: LiveExecutor = {
        run: async () => ({ ok: false, rows: [], error: 'boom' }),
        close: async () => undefined,
      };
      const named = await runSemanticCase({ ...common, provider: semanticProvider('SELECT missing FROM orders'), executor: namedErrorExecutor });
      expect(named).toEqual({ passed: false, repairs: 0, packs: 0 });
    } finally {
      await executor.close();
    }
  });

  it('recalls a host reason pack on the memory arm once down-ratings activate the rule', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const executor = sqliteExecutor(data);
    const entry: LiveCase = { id: '1', db: 'shop', question: 'List the order ids?', evidence: 'none', goldSql: 'SELECT id FROM orders ORDER BY id' };
    const schema = loadSchemasFor(data, ['shop']).get('shop') as NonNullable<ReturnType<ReturnType<typeof loadSchemasFor>['get']>>;
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-sem', join(dir, 'store'));
    const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: 'deepseek-chat' });
    try {
      for (let index = 0; index < 17; index += 1) {
        await runSemanticCase({
          provider: semanticProvider('SELECT amount FROM orders ORDER BY id', 'SELECT amount FROM orders ORDER BY id'),
          executor,
          arm: ARM,
          case: entry,
          gold: [[1], [2]],
          schema,
          bridge,
        });
      }
      await bridge.flush();
      await memory.host.distill();
      const seen: string[] = [];
      const outcome = await runSemanticCase({
        provider: semanticProvider('SELECT amount FROM orders ORDER BY id', 'SELECT id FROM orders ORDER BY id', { seen }),
        executor,
        arm: ARM,
        case: entry,
        gold: [[1], [2]],
        schema,
        bridge,
      });
      expect(outcome).toEqual({ passed: true, repairs: 1, packs: 1, semantic: 'values' });
      expect(seen[1]).toContain('<microglia-knowledge');
    } finally {
      await memory.close();
      await executor.close();
    }
  });

  it('marks the P1 bar reached when twenty memory-only repairs carry a host-reason pack', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    const executor = sqliteExecutor(data);
    const schema = loadSchemasFor(data, ['shop']).get('shop') as NonNullable<ReturnType<ReturnType<typeof loadSchemasFor>['get']>>;
    const memory = await openLiveMemory(MICROGLIA_PACKAGE, 'ns-sem-bar', join(dir, 'store'));
    const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: 'deepseek-chat' });
    const seed: LiveCase = { id: '0', db: 'shop', question: 'List the order ids?', evidence: 'none', goldSql: 'SELECT id FROM orders ORDER BY id' };
    const entries: LiveCase[] = Array.from({ length: 20 }, (_, index) => ({
      id: String(index + 1),
      db: 'shop',
      question: 'List the order ids?',
      evidence: 'none',
      goldSql: 'SELECT id FROM orders ORDER BY id',
    }));
    try {
      for (let index = 0; index < 17; index += 1) {
        await runSemanticCase({
          provider: semanticProvider('SELECT amount FROM orders ORDER BY id', 'SELECT amount FROM orders ORDER BY id'),
          executor,
          arm: ARM,
          case: seed,
          gold: [[1], [2]],
          schema,
          bridge,
        });
      }
      await bridge.flush();
      await memory.host.distill();
      const provider: LlmProvider = {
        id: 'semantic-bar',
        model: 'scripted',
        complete: async (request) => {
          const repairTurn = request.messages.some((message) => message.role === 'assistant');
          if (!repairTurn) return { text: 'SELECT amount FROM orders ORDER BY id', model: 'scripted', usage: volatileUsage };
          const text = request.messages.map((message) => message.content).join('\n');
          return {
            text: text.includes('<microglia-knowledge') ? 'SELECT id FROM orders ORDER BY id' : 'SELECT amount FROM orders ORDER BY id',
            model: 'scripted',
            usage: volatileUsage,
          };
        },
      };
      const report = await runLivePair({
        cases: entries,
        schemas: loadSchemasFor(data, ['shop']),
        provider,
        arm: ARM,
        executor,
        bridge,
        distill: () => memory.host.distill(),
        model: 'deepseek-chat',
        mode: 'semantic',
        ceilingYuan: 5,
        distillEvery: 10,
        concurrency: 2,
      });
      expect(report.mode).toBe('semantic');
      expect(report.paired.onlyMemory).toBe(20);
      expect(report.paired.netWins).toBe(20);
      expect(report.bar).toMatchObject({ netWins: 20, reached: true });
      expect(report.arms.control.repairs).toBe(20);
      expect(report.arms.memory.repairs).toBe(20);
      expect(report.arms.memory.packs).toBe(20);
      expect(report.cases.every((entry) => entry.semantic === 'values')).toBe(true);
    } finally {
      await memory.close();
      await executor.close();
    }
  });

  it('runs the semantic slice through the CLI and reports the 20-win bar', async () => {
    const dir = fixtureDir();
    const data = writeMiniDataset(dir);
    writeDevQuestions(data, [questionRow('1'), questionRow('4'), questionRow('15')]);
    const out = join(dir, 'report.json');
    const hooks = testHooks(data, {
      provider: () => semanticProvider('SELECT amount FROM orders ORDER BY id'),
    });
    const code = await main(
      baseArgs(data, out, ['--slice', 'semantic', '--warmup', 'none', '--limit', '2', '--distill-every', '1', '--ceiling', '5']),
      { DEEPSEEK_API_KEY: 'k' },
      hooks,
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      mode: string;
      total: number;
      arms: { control: { correct: number; repairs: number }; memory: { correct: number; repairs: number } };
      bar: { netWins: number; reached: boolean };
      cases: LiveCaseResult[];
    };
    expect(report.mode).toBe('semantic');
    expect(report.total).toBe(2);
    expect(report.cases.map((entry) => entry.id)).toEqual(['4', '15']);
    expect(report.arms.control.correct).toBe(2);
    expect(report.arms.memory.correct).toBe(2);
    expect(report.arms.control.repairs).toBe(2);
    expect(report.arms.memory.repairs).toBe(2);
    expect(report.bar.netWins).toBe(20);
    expect(report.bar.reached).toBe(false);
    expect(report.cases[0]?.semantic).toBe('values');
  });
});
