import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  censusOf,
  evaluateMicrogliaValue,
  frozenCasesOf,
  knowledgeCensusOf,
  latencySummary,
  loadSchemas,
  main,
  parseArgs,
  powerPlanOf,
  replayCases,
  type FrozenCase,
  type FrozenReport,
} from '../eval/bird/microglia-value.js';
import { createMicrogliaBridge } from './fixtures/microglia/bridge.js';
import type { MicrogliaHost } from './fixtures/microglia/bridge.js';

const MICROGLIA_PACKAGE = process.env.MICROGLIA_PACKAGE ?? resolve(process.cwd(), '../microglia/packages/microglia');

interface MgRun {
  complete(output: unknown, meta?: Record<string, unknown>): Promise<unknown>;
}
interface MgTask {
  begin(start: Record<string, unknown>): MgRun;
  complete(decision: Record<string, unknown>): Promise<unknown>;
}
interface MgInstance {
  openTask(open: { taskId: string; taskType: string; sessionId?: string }): MgTask;
  recall(query: Record<string, unknown>): Promise<unknown>;
  distill(): Promise<unknown>;
  close(): Promise<void>;
}

async function loadMicroglia(): Promise<{
  openMicroglia(options: Record<string, unknown>): Promise<MgInstance>;
  EmbeddedMemory: { open(journal: unknown): Promise<{ listKnowledge(filter?: Record<string, unknown>): Promise<unknown[]> }> };
  JsonlJournal: new (options: { dir: string }) => unknown;
  ruleInterpreter: (context: Record<string, unknown>) => unknown;
}> {
  const entry = (path: string) => pathToFileURL(join(MICROGLIA_PACKAGE, path)).href;
  const root = (await import(entry('dist/index.js'))) as Record<string, unknown>;
  const memory = (await import(entry('dist/memory/index.js'))) as Record<string, unknown>;
  const node = (await import(entry('dist/memory/node.js'))) as Record<string, unknown>;
  const distill = (await import(entry('dist/distill/index.js'))) as Record<string, unknown>;
  return {
    openMicroglia: root['openMicroglia'] as (options: Record<string, unknown>) => Promise<MgInstance>,
    EmbeddedMemory: memory['EmbeddedMemory'] as { open(journal: unknown): Promise<{ listKnowledge(filter?: Record<string, unknown>): Promise<unknown[]> }> },
    JsonlJournal: node['JsonlJournal'] as new (options: { dir: string }) => unknown,
    ruleInterpreter: distill['ruleInterpreter'] as (context: Record<string, unknown>) => unknown,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bird-microglia-value-'));
  tempDirs.push(dir);
  return dir;
}

const tiny = {
  db_id: 'shop',
  table_names: ['orders'],
  table_names_original: ['orders'],
  column_names_readable: [[-1, '*'], [0, 'order id'], [0, 'amount']],
  column_names_original: [[-1, '*'], [0, 'id'], [0, 'amount']],
  column_types: ['number', 'number', 'number'],
  foreign_keys: [],
};

function writeMiniDataset(dir: string): void {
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
}

function reportOf(cases: readonly Record<string, unknown>[]): FrozenReport {
  return { cases: cases as unknown as FrozenReport['cases'] };
}

describe('bird microglia value helpers', () => {
  it('reads one arm, maps execution errors and refuses an incomplete case', () => {
    const report = reportOf([
      { arm: 'a', id: 1, passed: true, sql: 'SELECT 1', asked: { db: 'db', question: 'q1' } },
      { arm: 'b', id: 2, passed: false, sql: 'SELECT 2', asked: { db: 'db', question: 'q2' } },
      { arm: 'a', id: 3, passed: false, reason: 'values', sql: 'SELECT 3', asked: { db: 'db', question: 'q3' } },
      { arm: 'a', id: 4, passed: false, errorKind: 'execution', error: 'execution: bad', sql: 'SELECT 4', asked: { db: 'db', question: 'q4' } },
    ]);
    const cases = frozenCasesOf(report, 'a');
    expect(cases.map((entry) => entry.id)).toEqual(['1', '3', '4']);
    expect(cases[2]?.executionError).toBe('execution: bad');
    expect(() => frozenCasesOf(reportOf([{ arm: 'a', id: 5, passed: true }]), 'a')).toThrow(/lacks asked\.db/);
  });

  it('splits failures into callback-visible execution failures and host-reported semantic failures', () => {
    const cases: FrozenCase[] = [
      { id: '1', db: 'd', question: 'q', sql: 's', passed: true },
      { id: '2', db: 'd', question: 'q', sql: 's', passed: false, reason: 'values' },
      { id: '3', db: 'd', question: 'q', sql: 's', passed: false, reason: 'values' },
      { id: '4', db: 'd', question: 'q', sql: 's', passed: false, reason: 'column-count' },
      { id: '5', db: 'd', question: 'q', sql: 's', passed: false, executionError: 'execution: x' },
      { id: '6', db: 'd', question: 'q', sql: 's', passed: false },
    ];
    const census = censusOf(cases);
    expect(census).toMatchObject({
      total: 6,
      passed: 1,
      failures: 5,
      semanticFailures: 4,
      semanticByReason: { values: 2, 'column-count': 1, unclassified: 1 },
      executionFailures: 1,
    });
    expect(census.observabilityVisibleShare).toBeCloseTo(1 / 6);
    expect(census.semanticShareOfFailures).toBeCloseTo(4 / 5);
    const empty = censusOf([]);
    expect(empty.observabilityVisibleShare).toBe(0);
    expect(empty.semanticShareOfFailures).toBe(0);
  });

  it('builds schema cards from the split and refuses an unknown database', () => {
    const dir = fixtureDir();
    writeMiniDataset(dir);
    const schemas = loadSchemas(join(dir, 'dev_20240627'), ['shop']);
    expect(schemas.get('shop')?.[0]?.table).toBe('orders');
    expect(schemas.get('shop')?.[0]?.columns.map((column) => column.name)).toEqual(['id', 'amount']);
    expect(() => loadSchemas(join(dir, 'dev_20240627'), ['missing'])).toThrow(/no entry for missing/);
  });

  it('counts active knowledge and flags reason codes no failure class can recall', () => {
    const census = knowledgeCensusOf([
      { status: 'active', scope: { reasonCode: 'binding' } },
      { status: 'active', scope: { reasonCode: 'values' } },
      { status: 'active' },
      { status: 'candidate', scope: { reasonCode: 'syntax' } },
      { status: 'retired' },
    ]);
    expect(census.total).toBe(5);
    expect(census.active).toBe(3);
    expect(census.activeByStatus).toEqual({ active: 3, candidate: 1, retired: 1 });
    expect(census.activeReasonCodes).toEqual(['binding', 'universal', 'values']);
    expect(census.unreachableReasonCodes).toEqual(['universal', 'values']);
  });

  it('reports p50/p95 latencies, including the empty sample', () => {
    expect(latencySummary([])).toEqual({ p50: 0, p95: 0 });
    const result = latencySummary([5, 1, 4, 2, 3, 100]);
    expect(result.p50).toBe(3.5);
    expect(result.p95).toBe(76.3);
  });

  it('prices the live paired design and sees whether the split resolves the bar', () => {
    const plan = powerPlanOf(1532, 0.037);
    expect(plan.barPp).toBeCloseTo(1.04, 2);
    expect(plan.casesForBar).toBeGreaterThan(1532);
    expect(plan.resolvesBarAt80).toBe(false);
    // A fixed 16-win bar is a larger fraction of a smaller split, so a 700-case
    // design resolves it while the 1,532-case dev split does not.
    const small = powerPlanOf(700, 0.037);
    expect(small.barPp).toBeCloseTo(2.29, 2);
    expect(small.resolvesBarAt80).toBe(true);
    expect(powerPlanOf(0, 0.037).barPp).toBe(0);
  });

  it('parses the CLI arguments and refuses bad or missing ones', () => {
    const args = parseArgs(['--artifact', 'a', '--data', 'd', '--microglia', 'm', '--out', 'o']);
    expect(args).toEqual({ artifact: 'a', data: 'd', microglia: 'm', arm: 'macsql-prompt', out: 'o' });
    expect(parseArgs(['--artifact', 'a', '--data', 'd', '--microglia', 'm', '--arm', 'x', '--out', 'o']).arm).toBe('x');
    expect(() => parseArgs(['--bogus', 'x'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--artifact', 'a'])).toThrow(/--data/);
  });
});

describe('replaying the bridge against the linked microglia package', () => {
  it('refuses a replay case whose database has no schema card', async () => {
    const bridge = createMicrogliaBridge({
      microglia: {
        recall: async () => ({ rendered: '', ids: [], hash: '', tokens: 0 }),
        openTask: () => {
          throw new Error('not called');
        },
      },
      task: 'query',
    });
    await expect(
      replayCases({
        cases: [{ id: 'x', db: 'missing', question: 'q', sql: 'SELECT 1', passed: true }],
        schemas: new Map(),
        bridge,
        microglia: { distill: async () => undefined },
        failExecution: async () => {
          throw new Error('not called');
        },
        simulateHostFeedback: false,
        distillEvery: 1,
      }),
    ).rejects.toThrow(/no schema for missing/);
  });

  it('records accepted answers, rates semantic failures, recalls after engine failures and distills', async () => {
    const dir = fixtureDir();
    writeMiniDataset(dir);
    const modules = await loadMicroglia();
    const storeDir = join(dir, 'store');
    const store = await modules.EmbeddedMemory.open(new modules.JsonlJournal({ dir: storeDir }));
    const mg = await modules.openMicroglia({
      app: 'value-test',
      namespace: 'ns',
      store,
      interpreter: modules.ruleInterpreter,
    });
    try {
      const host: MicrogliaHost = {
        recall: (query) => mg.recall(query as unknown as Record<string, unknown>) as never,
        openTask: (open) => mg.openTask(open) as unknown as ReturnType<MicrogliaHost['openTask']>,
      };
      const bridge = createMicrogliaBridge({ microglia: host, task: 'query', model: 'replay', promptVersion: 'p' });
      const schemas = loadSchemas(join(dir, 'dev_20240627'), ['shop']);
      const cases: FrozenCase[] = [
        { id: '1', db: 'shop', question: 'how many orders?', sql: 'SELECT COUNT(*) AS n FROM orders', passed: true },
        { id: '2', db: 'shop', question: 'total amount?', sql: 'SELECT SUM(amount) AS s FROM orders', passed: false, reason: 'values' },
        // Eight corroborating binding failures are the activation threshold of a
        // negative outcome rule: each case is its own trace and task, so the eight
        // tasks count as independent evidence and the ninth failure recalls a pack.
        ...Array.from({ length: 10 }, (_, index) => ({
          id: String(index + 3),
          db: 'shop',
          question: `bad column ${String(index)}?`,
          sql: 'SELECT nope FROM orders',
          passed: false,
          executionError: 'execution: no such column: nope',
        })),
      ];
      const arm = await replayCases({
        cases,
        schemas,
        bridge,
        microglia: { distill: () => mg.distill() },
        failExecution: async () => {
          throw Object.assign(new Error('no such column: nope'), { engineError: { message: 'no such column: nope' } });
        },
        simulateHostFeedback: true,
        distillEvery: 1,
      });
      expect(arm.questions).toBe(12);
      expect(arm.accepted).toBe(2);
      expect(arm.failed).toBe(10);
      expect(arm.ratingsSent).toBe(1);
      expect(arm.recallCalls).toBeGreaterThan(0);
      expect(Object.keys(arm.failedByClass).length).toBeGreaterThan(0);
      expect(arm.packs.length).toBeGreaterThan(0);
      expect(arm.packs[0]?.tokens).toBeGreaterThan(0);
      expect(arm.recallLatencyMs.length).toBe(arm.recallCalls);
      const knowledge = await store.listKnowledge({ namespace: 'ns' });
      expect(knowledge.length).toBeGreaterThan(0);
    } finally {
      await mg.close();
    }
  });

  it('runs the full report and the CLI against a small frozen artifact', async () => {
    const dir = fixtureDir();
    writeMiniDataset(dir);
    const data = join(dir, 'dev_20240627');
    const artifactPath = join(dir, 'artifact.json');
    writeFileSync(
      artifactPath,
      JSON.stringify({
        cases: [
          { arm: 'macsql-prompt', id: '1', passed: true, sql: 'SELECT COUNT(*) AS n FROM orders', asked: { db: 'shop', question: 'how many orders?' } },
          { arm: 'macsql-prompt', id: '2', passed: false, reason: 'values', sql: 'SELECT SUM(amount) AS s FROM orders', asked: { db: 'shop', question: 'total amount?' } },
          {
            arm: 'macsql-prompt',
            id: '3',
            passed: false,
            errorKind: 'execution',
            error: 'execution: no such column: nope',
            sql: 'SELECT nope FROM orders',
            asked: { db: 'shop', question: 'missing column?' },
          },
          {
            arm: 'macsql-prompt',
            id: '4',
            passed: false,
            errorKind: 'execution',
            error: 'execution: no such column: nope',
            sql: 'SELECT nope FROM orders',
            asked: { db: 'shop', question: 'missing column again?' },
          },
          {
            arm: 'macsql-prompt',
            id: '5',
            passed: false,
            errorKind: 'execution',
            error: 'execution: recorded failure that now succeeds',
            sql: 'SELECT COUNT(*) AS n FROM orders',
            asked: { db: 'shop', question: 'stale execution error?' },
          },
          {
            arm: 'macsql-prompt',
            id: '6',
            passed: false,
            errorKind: 'execution',
            error: 'execution: OperationalError: interrupted',
            sql: 'WITH RECURSIVE slow(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM slow) SELECT sum(x) FROM slow',
            asked: { db: 'shop', question: 'recorded timeout?' },
          },
        ],
      }),
    );
    const out = join(dir, 'report.json');
    const report = await evaluateMicrogliaValue({
      artifact: artifactPath,
      data,
      microglia: MICROGLIA_PACKAGE,
      distillEvery: 1,
      discordantShare: 0.1,
    });
    expect(report.kind).toBe('bird-microglia-zero-call-replay');
    expect(report.census.total).toBe(6);
    expect(report.observabilityOnly.accepted).toBe(2);
    expect(report.observabilityOnly.failedByClass.timeout).toBe(1);
    expect(report.hostFeedbackSimulation.ratingsSent).toBe(1);
    expect(report.verdict.connector).toBe('accepted');
    expect(await main(['--artifact', artifactPath, '--data', data, '--microglia', MICROGLIA_PACKAGE, '--out', out])).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8')).census.total).toBe(6);
    await expect(main(['--artifact', artifactPath, '--data', data, '--microglia', join(dir, 'none'), '--out', out])).rejects.toThrow(/no microglia package/);
  });
});
