/**
 * The CLI assembly of the credentialed producer, driven end to end with a real
 * in-process oracle and a scripted provider. No mock of our own code: the same
 * `produceDpcArtifact`/`produceApexArtifact` core runs, the same gold execution
 * builds the reference, and the same writer persists the artifact.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { LlmProvider } from '../packages/ai/src/provider.js';
import type { BirdQuestion, BirdTable } from '../eval/bird/data.js';
import {
  buildProducer,
  isEntry,
  main,
  parseProducerArgs,
  productionDeps,
  referenceFromGold,
  type ProductionFactories,
  type ProducerDeps,
} from '../eval/bird/produce-run.js';

function scriptedProvider(replies: readonly string[]): LlmProvider {
  let call = 0;
  return {
    id: 'scripted',
    model: 'scripted-1',
    async complete() {
      const text = replies[Math.min(call, replies.length - 1)] ?? '';
      call += 1;
      return { text, model: 'scripted-1' };
    },
  };
}

const rows: BirdQuestion[] = [
  { question_id: 1, db_id: 'db1', question: 'Q1', evidence: '', SQL: 'SELECT GOLD', difficulty: 'simple' },
];
const tables = new Map<string, BirdTable>([
  ['db1', { db_id: 'db1', tableNames: ['t'], tableNamesReadable: ['t'], columnNames: [[0, 'a']], columnNamesReadable: [[0, 'a']], columnTypes: ['integer'], foreignKeys: [] }],
]);

function memOracle(answer: readonly (readonly unknown[])[]) {
  const run = async (_db: string, sql: string) => ({
    ok: true,
    rows: sql === 'SELECT GOLD' ? answer : [[9]],
    columns: [] as string[],
  });
  return { run, close: async () => {} };
}

describe('parseProducerArgs', () => {
  it('reads flags with defaults', () => {
    const cfg = parseProducerArgs(['--questions', 'q.json', '--dpc-out', 'd.json', '--apex-out', 'a.json']);
    expect(cfg.questionsFile).toBe('q.json');
    expect(cfg.dpcOut).toBe('d.json');
    expect(cfg.apexOut).toBe('a.json');
    expect(cfg.limit).toBe(0);
    expect(cfg.candidates).toBe(3);
    expect(cfg.maxSteps).toBe(6);
  });

  it('requires --questions, --dpc-out and --apex-out', () => {
    expect(() => parseProducerArgs(['--questions', 'q.json'])).toThrow('--dpc-out');
    expect(() => parseProducerArgs([])).toThrow('--questions');
    expect(() => parseProducerArgs(['--questions', 'q.json', '--dpc-out', 'd.json'])).toThrow('--apex-out');
  });

  it('falls back to defaults for invalid numeric flags', () => {
    const cfg = parseProducerArgs([
      '--questions', 'q.json', '--dpc-out', 'd.json', '--apex-out', 'a.json',
      '--limit', 'abc', '--candidates', '-2', '--max-steps', 'x',
    ]);
    expect(cfg.limit).toBe(0);
    expect(cfg.candidates).toBe(3);
    expect(cfg.maxSteps).toBe(6);
    expect(cfg.tablesFile).toBe('eval/.cache/bird/minidev/MINIDEV/dev_tables.json');
    expect(cfg.dataset).toBe('bird-minidev');
    expect(cfg.recordedAt).toBeTruthy();
  });

  it('accepts explicit tables, dataset, recorded-at and valid numbers', () => {
    const cfg = parseProducerArgs([
      '--questions', 'q.json', '--dpc-out', 'd.json', '--apex-out', 'a.json',
      '--tables', 'my-tables.json', '--dataset', 'bird-dev', '--recorded-at', 'T',
      '--limit', '5', '--candidates', '2', '--max-steps', '4',
    ]);
    expect(cfg.tablesFile).toBe('my-tables.json');
    expect(cfg.dataset).toBe('bird-dev');
    expect(cfg.recordedAt).toBe('T');
    expect(cfg.limit).toBe(5);
    expect(cfg.candidates).toBe(2);
    expect(cfg.maxSteps).toBe(4);
  });
});

describe('isEntry', () => {
  it('matches only when argv1 resolves to the module URL', () => {
    const moduleUrl = pathToFileURL('/app/eval/bird/produce-run.ts').href;
    expect(isEntry(undefined, moduleUrl)).toBe(false);
    expect(isEntry('/other/file', moduleUrl)).toBe(false);
    expect(isEntry('/app/eval/bird/produce-run.ts', moduleUrl)).toBe(true);
  });
});

describe('productionDeps', () => {
  it('wires injected factories into deps and closes the oracle', async () => {
    const oracle = memOracle([[1]]);
    const factories: ProductionFactories = {
      provider: () => scriptedProvider(['SELECT 1']),
      oracle: () => oracle,
      write: () => {},
    };
    const { deps, close } = productionDeps({ LLM_MODEL: 'x', BIRD_DATABASES: 'db' }, factories);
    expect(deps.provider.id).toBe('scripted');
    const result = await deps.execute('db1', 'SELECT GOLD');
    expect(result.rows).toEqual([[1]]);
    await close();
  });

  it('builds real provider and oracle from env without calling a model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'produce-prod-'));
    const out = join(dir, 'artifact.json');
    // No factories: exercises the real provider/oracle/write lambdas. Constructing
    // an HTTP provider and spawning the oracle process makes no model call; closing
    // terminates the child. The write lambda is exercised through deps.write.
    const { deps, close } = productionDeps({
      LLM_MODEL: 'deepseek-chat',
      LLM_BASE_URL: 'https://api.deepseek.com/v1',
      LLM_API_KEY: 'not-used-in-this-test',
      BIRD_DATABASES: 'eval/.cache/bird/minidev/MINIDEV/dev_databases',
    });
    expect(deps.provider.id).toBe('http');
    expect(deps.provider.model).toBe('deepseek-chat');
    deps.write(out, { ok: true });
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ ok: true });
    // The production writer must create its parent directory: in CI eval/out/
    // does not exist on a fresh checkout, and a bare writeFileSync fails ENOENT
    // after every model call has already been paid for.
    const nested = join(dir, 'nested', 'deeper', 'artifact.json');
    deps.write(nested, { ok: 2 });
    expect(JSON.parse(readFileSync(nested, 'utf8'))).toEqual({ ok: 2 });
    await close();
  });

  it('falls back to default endpoints when the environment is empty', async () => {
    const { deps, close } = productionDeps({});
    expect(deps.provider.model).toBe('deepseek-chat');
    await close();
  });
});

describe('main', () => {
  it('runs the whole CLI with injected factories and logs success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'produce-main-'));
    const questionsFile = join(dir, 'q.json');
    const tablesFile = join(dir, 't.json');
    writeFileSync(questionsFile, JSON.stringify(rows));
    writeFileSync(tablesFile, JSON.stringify([{
      db_id: 'db1', table_names: ['t'], column_names: [[0, 'a']], column_types: ['integer'], foreign_keys: [],
    }]));
    const oracle = memOracle([[3]]);
    const factories: ProductionFactories = {
      provider: () => scriptedProvider([
        'SELECT X', 'SELECT X', 'SELECT X',
        'SELECT X', 'EXPLORE: SELECT GOLD', 'SQL: SELECT X', 'CONFIRM',
      ]),
      oracle: () => oracle,
      write: (path, data) => writeFileSync(path, `${JSON.stringify(data)}\n`),
    };
    const logs: string[] = [];
    const code = await main(
      ['--questions', questionsFile, '--tables', tablesFile, '--dpc-out', join(dir, 'dpc.json'), '--apex-out', join(dir, 'apex.json'), '--limit', '1', '--candidates', '3'],
      {},
      { factories, log: (line) => logs.push(line) },
    );
    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('1 DPC cases');
  });

  it('returns 1 and logs the error when args are malformed', async () => {
    const logs: string[] = [];
    const code = await main(['--questions', 'q'], {}, { log: (line) => logs.push(line) });
    expect(code).toBe(1);
    expect(logs.join('\n')).toContain('error:');
  });

  it('works with no options object, using the default log and factories', async () => {
    // Malformed args fail before any factory is used, so the default log path
    // runs with no network and no oracle process.
    const code = await main([], {});
    expect(code).toBe(1);
  });

  it('stringifies a non-Error thrown by a factory', async () => {
    const logs: string[] = [];
    const factories: ProductionFactories = {
      provider: () => { throw 'plain failure'; },
      oracle: () => memOracle([]),
      write: () => {},
    };
    const code = await main(
      ['--questions', 'q', '--dpc-out', 'd', '--apex-out', 'a'],
      {},
      { factories, log: (line) => logs.push(line) },
    );
    expect(code).toBe(1);
    expect(logs.join('\n')).toContain('plain failure');
  });
});

describe('reference mode', () => {
  it('defaults to gold and parses --reference-mode derived', () => {
    const base = ['--questions', 'q.json', '--dpc-out', 'd.json', '--apex-out', 'a.json'];
    expect(parseProducerArgs(base).referenceMode).toBe('gold');
    expect(parseProducerArgs([...base, '--reference-mode', 'derived']).referenceMode).toBe('derived');
  });

  it('falls back to gold for an unknown reference mode', () => {
    const cfg = parseProducerArgs([
      '--questions', 'q.json', '--dpc-out', 'd.json', '--apex-out', 'a.json',
      '--reference-mode', 'bogus',
    ]);
    expect(cfg.referenceMode).toBe('gold');
  });

  it('defaults the APEX budget hint to off and reads the explicit on flag', () => {
    const base = ['--questions', 'q.json', '--dpc-out', 'd.json', '--apex-out', 'a.json'];
    expect(parseProducerArgs(base).budgetHint).toBe(false);
    expect(parseProducerArgs([...base, '--budget-hint']).budgetHint).toBe(true);
  });

  it('referenceFromDerivation uses the provider and executor, never the gold SQL', async () => {
    const { referenceFromDerivation } = await import('../eval/bird/produce-run.js');
    const oracle = memOracle([[3]]);
    const provider = scriptedProvider(['```sql\nSELECT 8\n```']);
    const derive = referenceFromDerivation(provider, oracle.run, { maxAttempts: 2 });
    const out = await derive({
      id: '1', db: 'db1', question: 'Q', evidence: '', schema: 't(a)', goldSql: 'SELECT GOLD', goldRows: [[3]],
    });
    // The derived statement is SELECT 8 -> [[9]] in memOracle; gold would be [[3]].
    expect(out).toEqual([[9]]);
    expect(out).not.toEqual([[3]]);
  });

  it('buildProducer records the reference source on the artifact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'produce-src-'));
    const oracle = memOracle([[3]]);
    const provider = scriptedProvider([
      'SELECT 8', 'SELECT 8', 'SELECT 8',
      'SELECT 8', 'EXPLORE: SELECT GOLD', 'SQL: SELECT 8', 'CONFIRM',
    ]);
    const deps: ProducerDeps = {
      provider,
      execute: oracle.run,
      loadQuestions: () => rows,
      loadTables: () => tables,
      write: () => {},
    };
    const result = await buildProducer(
      {
        questionsFile: 'i', tablesFile: 'i', dpcOut: join(dir, 'd'), apexOut: join(dir, 'a'),
        limit: 1, candidates: 3, maxSteps: 6, recordedAt: 'T', dataset: 'bird-minidev',
        referenceMode: 'derived',
      },
      deps,
    );
    expect(result.dpc.referenceSource).toBe('derived');
  });
});

describe('referenceFromGold', () => {
  it('executes the gold statement to build an independent authority result', async () => {
    const oracle = memOracle([[3]]);
    const reference = referenceFromGold(oracle.run);
    const out = await reference({
      id: '1', db: 'db1', question: 'Q', evidence: '', schema: '', goldSql: 'SELECT GOLD', goldRows: [[3]],
    });
    expect(out).toEqual([[3]]);
  });

  it('returns no rows when the gold statement fails to execute', async () => {
    const reference = referenceFromGold(async () => ({ ok: false, rows: [], columns: [] }));
    const out = await reference({
      id: '1', db: 'db1', question: 'Q', evidence: '', schema: '', goldSql: 'SELECT GOLD', goldRows: [[3]],
    });
    expect(out).toEqual([]);
  });
});

describe('buildProducer', () => {
  it('assembles a full run: gold reference, real rows, written artifacts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'produce-run-'));
    const dpcOut = join(dir, 'dpc.json');
    const apexOut = join(dir, 'apex.json');
    const oracle = memOracle([[3]]);
    // DPC draws 3 candidates (all SELECT X -> [[9]]), shipped = first.
    // APEX: shipped direct, then EXPLORE/SQL/CONFIRM.
    const provider = scriptedProvider([
      'SELECT X', 'SELECT X', 'SELECT X', // DPC candidates
      'SELECT X', 'EXPLORE: SELECT GOLD', 'SQL: SELECT X', 'CONFIRM', // APEX
    ]);
    const deps: ProducerDeps = {
      provider,
      execute: oracle.run,
      loadQuestions: () => rows,
      loadTables: () => tables,
      write: (path, data) => writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`),
    };
    const result = await buildProducer(
      {
        questionsFile: 'ignored.json', tablesFile: 'ignored.json',
        dpcOut, apexOut, limit: 1, candidates: 3, maxSteps: 6,
        recordedAt: '2026-12-05T00:00:00.000Z', dataset: 'bird-minidev',
      },
      deps,
    );
    expect(result.dpc.cases).toHaveLength(1);
    expect(result.dpc.cases[0]!.reference).toEqual([[3]]);
    expect(result.dpc.cases[0]!.candidates[0]!.rows).toEqual([[9]]);
    expect(result.apex.traces).toHaveLength(1);
    expect(JSON.parse(readFileSync(dpcOut, 'utf8')).kind).toBe('bird-dpc');
    expect(JSON.parse(readFileSync(apexOut, 'utf8')).kind).toBe('bird-apex');
  });
});
