/**
 * r424 tests for the DeepEye Gate 1 probe helpers.
 *
 * Everything here runs without a model or a database: the subset filter, config renderer,
 * snapshot bill guard and the scoring arithmetic are pure or use an injected oracle, so a
 * regression in the ceiling or the denominator fails here rather than on a paid run.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CEILING_YUAN,
  GATE1_IDS,
  KEY_PLACEHOLDER,
  PASS_AT_LEAST,
  PRICE_YUAN_PER_MILLION,
  UPSTREAM_COMMIT,
  costYuan,
  crossedCeiling,
  filterDev,
  hiddenPreliminaryTokens,
  itemTokens,
  main,
  renderConfig,
  scoreGate1,
  sumSnapshotTokens,
} from '../eval/bird/deepeye-probe.js';
import type { Oracle } from '../eval/bird/oracle.js';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepeye-probe-'));
  temps.push(dir);
  return dir;
}

function sticky(prompt: number, completion: number): string {
  return JSON.stringify({
    input: { question_id: 1 },
    pipeline_artifacts: { metrics: { total_llm_cost: { prompt_tokens: prompt, completion_tokens: completion } } },
  });
}

function scoringOracle(counter: { closed: number }): Oracle {
  return {
    databaseRoot: '/stub',
    run: async (_db, sql) => {
      if (sql === 'BROKEN') return { ok: false, columns: [], rows: [], ms: 0, error: 'no such table' };
      return { ok: true, columns: ['c'], rows: [[sql === 'GOOD' || sql === 'MATCH' ? 'MATCH' : sql]], ms: 0 };
    },
    close: async () => {
      counter.closed += 1;
    },
  };
}

describe('the frozen Gate 1 constants', () => {
  it('hold the registered slice, ceiling and pass mark', () => {
    expect(GATE1_IDS).toHaveLength(25);
    expect(new Set(GATE1_IDS).size).toBe(25);
    expect(GATE1_IDS[0]).toBe(4);
    expect(GATE1_IDS[24]).toBe(1526);
    expect(CEILING_YUAN).toBe(8.69);
    expect(PASS_AT_LEAST).toBe(14);
    expect(PRICE_YUAN_PER_MILLION).toEqual({ prompt: 2, completion: 8 });
    expect(UPSTREAM_COMMIT).toBe('252ab45a7adf9f88fb93d1ff27ca019d20f0449a');
  });
});

describe('filterDev narrows the official split to the registered ids', () => {
  it('keeps only matching numeric question ids', () => {
    const raw = [
      { question_id: 4, db_id: 'a' },
      { question_id: 57, db_id: 'b' },
      { question_id: 5, db_id: 'c' },
      { question_id: '4', db_id: 'd' },
      null,
      'not a row',
      [],
    ];
    const rows = filterDev(raw, [4, 57]);
    expect(rows.map((row) => row.question_id)).toEqual([4, 57]);
  });

  it('refuses a subset whose size differs from the requested ids', () => {
    expect(() => filterDev([{ question_id: 4 }], [4, 57])).toThrow('dev subset has 1 questions, expected 2');
  });

  it('refuses a repeated question id', () => {
    expect(() => filterDev([{ question_id: 4 }, { question_id: 4 }], [4])).toThrow('repeats question_id 4');
  });

  it('refuses a non-array dev payload', () => {
    expect(() => filterDev({ questions: [] }, [4])).toThrow('dev json must be an array');
  });
});

describe('renderConfig injects the key without leaving a placeholder', () => {
  it('replaces every occurrence of the placeholder', () => {
    const template = `a = "${KEY_PLACEHOLDER}"\nb = "${KEY_PLACEHOLDER}"\n`;
    const rendered = renderConfig(template, ' sk-test-123 ');
    expect(rendered).toBe('a = "sk-test-123"\nb = "sk-test-123"\n');
  });

  it('refuses an empty key', () => {
    expect(() => renderConfig(`a = "${KEY_PLACEHOLDER}"`, '   ')).toThrow('DEEPSEEK_API_KEY is empty');
  });

  it('refuses a template without the placeholder', () => {
    expect(() => renderConfig('model = "deepseek-chat"', 'sk-test')).toThrow('config template has no API key placeholder');
  });

  it('refuses a key that is itself the placeholder, which would leave the token behind', () => {
    expect(() => renderConfig(`a = "${KEY_PLACEHOLDER}"`, KEY_PLACEHOLDER)).toThrow('still holds the API key placeholder');
  });
});

describe('snapshot token accounting', () => {
  it('reads one item and refuses records missing the bill', () => {
    expect(itemTokens(JSON.parse(sticky(10, 5)))).toEqual({ prompt: 10, completion: 5 });
    expect(() => itemTokens(null)).toThrow('snapshot record must be an object');
    expect(() => itemTokens([])).toThrow('snapshot record must be an object');
    expect(() => itemTokens({})).toThrow('no pipeline_artifacts');
    expect(() => itemTokens({ pipeline_artifacts: {} })).toThrow('no pipeline_artifacts.metrics');
    expect(() => itemTokens({ pipeline_artifacts: { metrics: {} } })).toThrow('no total_llm_cost');
    expect(() => itemTokens({ pipeline_artifacts: { metrics: { total_llm_cost: { prompt_tokens: '1', completion_tokens: 2 } } } })).toThrow(
      'numeric prompt_tokens and completion_tokens',
    );
  });

  it('sums the cumulative bill over every non-blank line', () => {
    const jsonl = `${sticky(100, 10)}\n\n${sticky(50, 20)}\n`;
    expect(sumSnapshotTokens(jsonl)).toEqual({
      promptTokens: 150,
      completionTokens: 30,
      items: 2,
      hiddenPreliminaryPrompt: 0,
      hiddenPreliminaryCompletion: 0,
    });
  });

  it('adds the preliminary SQL usage upstream keeps out of total_llm_cost', () => {
    const withPreliminary = JSON.stringify({
      input: {
        question_id: 1,
        few_shot_preparation_metadata: { preliminary_sql: { token_usage: { prompt_tokens: 1000, completion_tokens: 200 } } },
      },
      pipeline_artifacts: { metrics: { total_llm_cost: { prompt_tokens: 10, completion_tokens: 5 } } },
    });
    expect(hiddenPreliminaryTokens(JSON.parse(withPreliminary))).toEqual({ prompt: 1000, completion: 200 });
    expect(itemTokens(JSON.parse(withPreliminary))).toEqual({ prompt: 1010, completion: 205 });
    const totals = sumSnapshotTokens(`${withPreliminary}\n`);
    expect(totals).toEqual({
      promptTokens: 1010,
      completionTokens: 205,
      items: 1,
      hiddenPreliminaryPrompt: 1000,
      hiddenPreliminaryCompletion: 200,
    });
    // Absent metadata contributes nothing: snapshots before the preparation stage have no
    // such field at all. Anything present but unreadable throws, because a silent zero would
    // let a schema change put the bill back under the ceiling (fail-closed).
    for (const record of [
      null,
      {},
      { input: null },
      { input: {} },
      { input: { few_shot_preparation_metadata: null } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: null } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: {} } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: { source: 'map', selected: false, token_usage: null } } } },
    ]) {
      expect(hiddenPreliminaryTokens(record)).toEqual({ prompt: 0, completion: 0 });
    }
    for (const record of [
      { input: { few_shot_preparation_metadata: { preliminary_sql: { token_usage: 'oops' } } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: { token_usage: { prompt_tokens: '1', completion_tokens: 2 } } } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: { token_usage: { prompt_tokens: 1 } } } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: { token_usage: { prompt_tokens: -1, completion_tokens: 0 } } } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: { source: 'generated', selected: true } } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: { token_usage: { prompt_tokens: Number.NaN, completion_tokens: 0 } } } } },
      { input: { few_shot_preparation_metadata: { preliminary_sql: { token_usage: { prompt_tokens: 1, completion_tokens: Number.POSITIVE_INFINITY } } } } },
    ]) {
      expect(() => hiddenPreliminaryTokens(record)).toThrow();
    }
  });

  it('refuses an empty snapshot and a malformed line', () => {
    expect(() => sumSnapshotTokens('\n  \n')).toThrow('snapshot holds no item');
    expect(() => sumSnapshotTokens('{not json}\n')).toThrow('snapshot line is not JSON');
  });

  it('prices tokens at the list rate and stops at the ceiling inclusively', () => {
    expect(costYuan({ promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBe(10);
    expect(costYuan({ promptTokens: 25_000, completionTokens: 12_345 })).toBe(0.1488);
    const exact = { promptTokens: 0, completionTokens: 1_086_250 };
    expect(costYuan(exact)).toBe(CEILING_YUAN);
    expect(crossedCeiling(exact)).toBe(true);
    expect(crossedCeiling({ promptTokens: 0, completionTokens: 1_086_249 })).toBe(false);
    expect(crossedCeiling({ promptTokens: 0, completionTokens: 2_000_000 }, 50)).toBe(false);
  });
});

describe('scoreGate1 applies the registered rule over the full denominator', () => {
  const devRows = GATE1_IDS.map((id) => ({ question_id: id, db_id: `db${String(id)}`, SQL: 'MATCH' }));

  it('counts a missing or unparsable prediction as wrong and keeps it in the slice', async () => {
    const predictions = new Map<string, string>([
      ['4', 'GOOD'],
      ['57', 'BAD'],
      ['98', 'BROKEN'],
    ]);
    const judged: string[] = [];
    const score = await scoreGate1(predictions, devRows, async (_db, sql, gold) => {
      judged.push(sql);
      expect(gold).toBe('MATCH');
      return sql === 'GOOD';
    });
    expect(score.slice).toBe(25);
    expect(score.captured).toBe(1);
    expect(score.passed).toBe(false);
    expect(score.passAtLeast).toBe(14);
    expect(score.cases[0]).toEqual({ id: 4, db: 'db4', passed: true });
    expect(score.cases[1]).toEqual({ id: 57, db: 'db57', passed: false });
    expect(score.cases[2]).toEqual({ id: 98, db: 'db98', passed: false });
    expect(score.cases[3]).toEqual({ id: 131, db: 'db131', passed: false });
    expect(judged).toEqual(['GOOD', 'BAD', 'BROKEN']);
  });

  it('passes at exactly 14 captured and fails at 13', async () => {
    const fourteen = new Map(GATE1_IDS.slice(0, 14).map((id) => [String(id), 'GOOD']));
    const pass = await scoreGate1(fourteen, devRows, async (_db, sql) => sql === 'GOOD');
    expect(pass.captured).toBe(14);
    expect(pass.passed).toBe(true);
    const thirteen = new Map(GATE1_IDS.slice(0, 13).map((id) => [String(id), 'GOOD']));
    const stop = await scoreGate1(thirteen, devRows, async (_db, sql) => sql === 'GOOD');
    expect(stop.captured).toBe(13);
    expect(stop.passed).toBe(false);
  });

  it('refuses a dev file missing a pre-registered id and skips rows without usable fields', async () => {
    await expect(scoreGate1(new Map(), [devRows[0] as Record<string, unknown>], async () => true)).rejects.toThrow(
      'no row for pre-registered id 57',
    );
    const ragged = [
      ...devRows,
      { question_id: '4', db_id: 'x', SQL: 'y' },
      { question_id: 99, db_id: 'x' },
      { question_id: 98, SQL: 'y' },
    ];
    const score = await scoreGate1(new Map([['4', 'GOOD']]), ragged, async () => true);
    expect(score.captured).toBe(1);
  });
});

describe('main dispatches each probe command', () => {
  it('subset writes the 25 rows to the output path', async () => {
    const dir = workspace();
    const dev = join(dir, 'dev.json');
    const out = join(dir, 'nested', 'dev.25.json');
    const rows: unknown[] = GATE1_IDS.map((id) => ({ question_id: id, db_id: 'd', SQL: 's' }));
    rows.push({ question_id: 9999 });
    writeFileSync(dev, JSON.stringify(rows));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main(['subset', '--dev', dev, '--out', out])).toBe(0);
      expect(JSON.parse(readFileSync(out, 'utf8'))).toHaveLength(25);
    } finally {
      log.mockRestore();
    }
  });

  it('render-config reads the key from the injected environment', async () => {
    const dir = workspace();
    const template = join(dir, 'template.toml');
    const out = join(dir, 'sub', 'config.toml');
    writeFileSync(template, `api_key = "${KEY_PLACEHOLDER}"\n`);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main(['render-config', '--template', template, '--out', out], { env: { DEEPSEEK_API_KEY: 'sk-x' } })).toBe(0);
      expect(readFileSync(out, 'utf8')).toBe('api_key = "sk-x"\n');
      await expect(main(['render-config', '--template', template, '--out', out], { env: {} })).rejects.toThrow(
        'DEEPSEEK_API_KEY is empty',
      );
    } finally {
      log.mockRestore();
    }
  });

  it('guard returns 0 under the ceiling and 3 at or above it', async () => {
    const dir = workspace();
    const low = join(dir, 'low.jsonl');
    const high = join(dir, 'high.jsonl');
    writeFileSync(low, `${sticky(1000, 1000)}\n`);
    writeFileSync(high, `${sticky(0, 1_100_000)}\n`);
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(await main(['guard', '--snapshot', low])).toBe(0);
      expect(await main(['guard', '--snapshot', high])).toBe(3);
      const report = JSON.parse(lines[1] as string) as { over: boolean; costYuan: number; ceilingYuan: number };
      expect(report.over).toBe(true);
      expect(report.costYuan).toBe(8.8);
      expect(report.ceilingYuan).toBe(CEILING_YUAN);
      expect(await main(['guard', '--snapshot', low, '--expect', '1'])).toBe(0);
      await expect(main(['guard', '--snapshot', low, '--expect', '25'])).rejects.toThrow(
        'snapshot has 1 items, expected 25',
      );
      await expect(main(['guard', '--snapshot', low, '--expect', 'twenty'])).rejects.toThrow(
        '--expect must be a positive integer',
      );
      await expect(main(['guard', '--snapshot', low, '--expect', '0'])).rejects.toThrow(
        '--expect must be a positive integer',
      );
      await expect(main(['guard', '--snapshot', low, '--expect'])).rejects.toThrow(
        '--expect must be a positive integer',
      );
    } finally {
      log.mockRestore();
    }
  });

  it('guard honours an explicit ceiling and writes its report to --out', async () => {
    const dir = workspace();
    const snapshot = join(dir, 'snap.jsonl');
    const out = join(dir, 'out', 'guard.json');
    writeFileSync(snapshot, `${sticky(0, 1_127_500)}\n`);
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(await main(['guard', '--snapshot', snapshot, '--ceiling', '15.96', '--expect', '1', '--out', out])).toBe(0);
      const report = JSON.parse(lines[0] as string) as { costYuan: number; ceilingYuan: number; over: boolean };
      expect(report.costYuan).toBe(9.02);
      expect(report.ceilingYuan).toBe(15.96);
      expect(report.over).toBe(false);
      expect(readFileSync(out, 'utf8')).toBe(`${lines[0] as string}\n`);
      expect(await main(['guard', '--snapshot', snapshot, '--ceiling', '9'])).toBe(3);
      await expect(main(['guard', '--snapshot', snapshot, '--ceiling', 'zero'])).rejects.toThrow(
        '--ceiling must be a positive number',
      );
      await expect(main(['guard', '--snapshot', snapshot, '--ceiling'])).rejects.toThrow(
        '--ceiling must be a positive number',
      );
      await expect(main(['guard', '--snapshot', snapshot, '--ceiling', '-1'])).rejects.toThrow(
        '--ceiling must be a positive number',
      );
      await expect(main(['guard', '--snapshot', snapshot, '--ceiling', '0'])).rejects.toThrow(
        '--ceiling must be a positive number',
      );
      expect(await main(['guard', '--snapshot', snapshot, '--out', ''])).toBe(3);
    } finally {
      log.mockRestore();
    }
  });

  it('score runs the injected oracle and writes the gate verdict', async () => {
    const dir = workspace();
    const predictions = join(dir, 'predictions.json');
    const dev = join(dir, 'dev.json');
    const out = join(dir, 'out', 'score.json');
    const pairs = GATE1_IDS.map((id) => [String(id), id === 4 ? 'GOOD' : id === 57 ? 'BAD' : id === 98 ? 'BROKEN' : 'MISSING_SQL']);
    const record = Object.fromEntries(pairs.filter(([id]) => Number(id) > 98 || Number(id) === 4));
    writeFileSync(predictions, JSON.stringify({ ...record, 57: 'BAD', 98: 'BROKEN', 2000: 42 }));
    writeFileSync(dev, JSON.stringify(GATE1_IDS.map((id) => ({ question_id: id, db_id: 'd', SQL: 'MATCH' }))));
    const counter = { closed: 0 };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(
        await main(['score', '--predictions', predictions, '--dev', dev, '--db-root', join(dir, 'dbs'), '--out', out], {
          oracle: scoringOracle(counter),
        }),
      ).toBe(0);
      const score = JSON.parse(readFileSync(out, 'utf8')) as { captured: number; passed: boolean; slice: number };
      expect(score.slice).toBe(25);
      expect(score.captured).toBe(1);
      expect(score.passed).toBe(false);
      expect(counter.closed).toBe(0);
      const owned = { closed: 0 };
      const root = join(dir, 'dbs');
      expect(
        await main(['score', '--predictions', predictions, '--dev', dev, '--db-root', root, '--out', out], {
          oracleFactory: (dbRoot) => {
            expect(dbRoot).toBe(resolve(root));
            return scoringOracle(owned);
          },
        }),
      ).toBe(0);
      expect(owned.closed).toBe(1);
    } finally {
      log.mockRestore();
    }
  });

  it('score rejects malformed inputs and every command rejects a missing flag', async () => {
    const dir = workspace();
    const predictions = join(dir, 'predictions.json');
    const dev = join(dir, 'dev.json');
    writeFileSync(predictions, '[]');
    writeFileSync(dev, '{}');
    await expect(main(['score', '--predictions', predictions, '--dev', dev, '--db-root', dir, '--out', join(dir, 'x')])).rejects.toThrow(
      'predictions must be an object',
    );
    writeFileSync(predictions, '{}');
    await expect(main(['score', '--predictions', predictions, '--dev', dev, '--db-root', dir, '--out', join(dir, 'x')])).rejects.toThrow(
      'dev json must be an array',
    );
    await expect(main(['subset', '--dev', join(dir, 'nope.json')])).rejects.toThrow('missing --out');
    await expect(main(['render-config', '--out', join(dir, 'x.toml')])).rejects.toThrow('missing --template');
    await expect(main(['guard'])).rejects.toThrow('missing --snapshot');
    await expect(main([])).rejects.toThrow('usage: deepeye-probe.ts');
    await expect(main(['unknown'])).rejects.toThrow('usage: deepeye-probe.ts');
  });
});
