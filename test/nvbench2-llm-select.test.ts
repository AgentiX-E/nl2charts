import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { describe, expect, it } from 'vitest';
import type { LlmProvider, LlmResponse } from '@agentix-e/nl2charts-ai';
import {
  applySelection,
  candidatesBlock,
  columnsLine,
  main,
  parseArgs,
  parseSelection,
  pendingOf,
  poolOf,
  runSelect,
  selectPrompt,
  summaryLine,
} from '../eval/nvbench2/llm-select.js';
import { answerOf, PROMPT_VERSION, type StoredAnswer } from '../eval/nvbench2/arm.js';
import { openStore } from '../eval/text2vis/content-store.js';
import type { SplitRow } from '../eval/nvbench2/check.js';
import type { Chart, FieldTypes } from '../eval/nvbench2/judge.js';
import type { FeedbackSample } from '../eval/nvbench2/feedback-probe.js';

const TYPES: FieldTypes = { name: 'category', amount: 'quantitative', region: 'category' };
const ONE: FieldTypes = { name: 'category' };
const GOLD = { mark: 'bar', encoding: { x: { field: 'name' }, y: { field: 'amount', aggregate: 'sum' } } };
const OTHER = { mark: 'line', encoding: { x: { field: 'name' }, y: { field: 'amount' } } };
const THIRD = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'amount' } } };
// Bar over the swapped axes: the pool reaches GOLD from this chart with an aggregate edit at index 11.
const BASE = { mark: 'bar', encoding: { x: { field: 'amount' }, y: { field: 'name' } } };
const COUNT = { mark: 'bar', encoding: { x: { field: 'name' }, y: { aggregate: 'count' } } };
const Q = 'total amount by name and region';
const ask = (index: number): string => `${Q} Q${String(index)}`;

function row(
  index: number,
  golds: unknown[] = [GOLD],
  csv = 'a.csv',
  columns: string[] = ['name', 'amount', 'region'],
): SplitRow {
  return { index, csv, question: ask(index), golds, columns, examples: {}, counts: {} };
}

function sample(
  index: number,
  predictions: readonly unknown[],
  golds: readonly Chart[] = [GOLD],
  csv = 'a.csv',
): FeedbackSample {
  return { csv, question: ask(index), predictions, golds };
}

/** A provider that replays a scripted list of replies, so the run's numbers are determined. */
type ScriptedReply = string | { text?: string; finishReason?: LlmResponse['finishReason']; usage?: 'none' | 'cached' } | Error;

function fakeProvider(
  replies: readonly ScriptedReply[],
  model = 'deepseek-chat',
): LlmProvider & { readonly seen: string[]; calls: number } {
  const seen: string[] = [];
  const provider = {
    id: 'fake',
    model,
    seen,
    calls: 0,
    complete: async (request: { messages: ReadonlyArray<{ content: string }> }): Promise<LlmResponse> => {
      seen.push(request.messages.map((message) => message.content).join('\n'));
      const next = replies[Math.min(provider.calls, replies.length - 1)];
      provider.calls += 1;
      if (next instanceof Error) throw next;
      if (typeof next === 'string') {
        return { text: next, model, usage: { promptTokens: 100, completionTokens: 40 }, finishReason: 'stop' };
      }
      const usage = next?.usage === 'none'
        ? undefined
        : next?.usage === 'cached'
          ? { promptTokens: 100, completionTokens: 40, cachedPromptTokens: 30 }
          : { promptTokens: 100, completionTokens: 40 };
      return {
        text: next?.text ?? '',
        model,
        ...(usage === undefined ? {} : { usage }),
        finishReason: next?.finishReason ?? 'stop',
      };
    },
  };
  return provider;
}

/** The mixed fixture: 8 scored questions, 7 with a pool wider than k, one trivial, one empty-gold skipped. */
function mixedFixture(): { rows: SplitRow[]; samples: FeedbackSample[] } {
  const rows = [
    row(0), // baseline hit; selection keeps the gold on another slot
    row(1), // baseline miss; pool carries the gold at index 11 and the reply picks it
    row(2), // baseline hit; the reply picks three non-gold candidates and loses it
    row(3), // baseline miss; malformed reply
    row(4), // baseline miss; truncated reply
    row(5), // baseline miss; the call fails
    row(6), // baseline miss; a reply that wraps its array in prose recovers it
    row(7, [GOLD], 'b.csv', ['name']), // pool no wider than k: trivial, no call
    row(8, []), // empty gold: skipped
  ];
  const samples = [
    sample(0, [GOLD, OTHER, THIRD]),
    sample(1, [BASE]),
    sample(2, [GOLD, BASE, OTHER]),
    sample(3, [BASE]),
    sample(4, [BASE]),
    sample(5, [BASE]),
    sample(6, [BASE]),
    sample(7, [COUNT], [GOLD], 'b.csv'),
    sample(8, [BASE], []),
  ];
  return { rows, samples };
}

const MIXED_REPLIES: readonly ScriptedReply[] = [
  '[1, 4, 5]',
  '[11]',
  '[2, 3, 4]',
  'not an array',
  { text: '', finishReason: 'length' },
  toNl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'endpoint down'),
  'The best candidates are [11] for this question.',
];

describe('the pool', () => {
  it('builds the baseline from the constrained top-k and the pool wider than k', () => {
    const pooled = poolOf({ row: row(0), types: TYPES, predictions: [GOLD, OTHER, THIRD], k: 3 });
    expect(pooled.baseline).toHaveLength(3);
    expect(pooled.pool.length).toBeGreaterThan(3);
    expect(pooled.pool[0]).toEqual(GOLD);
    expect(pooled.grounding.mentions.length).toBeGreaterThan(0);

    const constrained = poolOf({
      row: row(0),
      types: TYPES,
      predictions: [COUNT],
      k: 3,
    });
    // count-group-color: the question names a category column, so the pool carries the grouped bar.
    expect(constrained.pool.some((chart) => JSON.stringify(chart).includes('"color"'))).toBe(true);

    const bare = poolOf({
      row: { index: 0, csv: 'a.csv', question: ask(0), golds: [] } as unknown as SplitRow,
      types: TYPES,
      predictions: [BASE],
      k: 3,
    });
    expect(bare.schema.columns).toEqual([]);
    expect(bare.schema.examples).toEqual({});
    expect(bare.schema.counts).toEqual({});
  });

  it('states each column with its kind, distinct count and up to five examples', () => {
    expect(columnsLine(
      ['name', 'amount'],
      { name: 'category' },
      { name: ['a', 'b', 1, 2, 3, 4], amount: 'not-a-list' },
      { name: 3, amount: 'x' },
    )).toBe('name (category) [3 distinct]: a, b, 1, 2, 3, amount');
    expect(columnsLine(['name'], { name: 'category' }, { name: [] }, { name: -1 })).toBe('name (category)');
  });

  it('numbers the candidates from one in pool order', () => {
    expect(candidatesBlock([GOLD, OTHER])).toBe(`1. ${JSON.stringify(GOLD)}\n2. ${JSON.stringify(OTHER)}`);
  });

  it('writes the selector prompt with the fixed system half and the numbered table and candidates', () => {
    const pooled = poolOf({ row: row(0), types: TYPES, predictions: [GOLD, OTHER, THIRD], k: 3 });
    const [system, user] = selectPrompt({
      row: { ...row(0), examples: { name: ['a'] }, counts: { name: 2 } },
      types: TYPES,
      pooled,
      k: 3,
    });
    expect(system).toContain('Choose at most 3 candidates for this question.');
    expect(system).toContain('JSON array of integers');
    expect(user).toContain('Table columns: name (category) [2 distinct]: a, amount (quantitative), region (category)');
    expect(user).toContain(`Question: ${ask(0)}`);
    expect(user).toContain(`1. ${JSON.stringify(GOLD)}`);
    expect(user).not.toContain('golds');

    const bare = selectPrompt({
      row: { index: 0, csv: 'a.csv', question: ask(0), golds: [] } as unknown as SplitRow,
      types: TYPES,
      pooled,
      k: 3,
    });
    expect(bare[1].startsWith('Table columns: \nQuestion:')).toBe(true);
  });
});

describe('the selection reply', () => {
  it('parses a strict array of in-range integers, deduplicated in order', () => {
    expect(parseSelection('  [3, 1, 3, 2] ', 4)).toEqual([2, 0, 1]);
    expect(parseSelection('The answer is [2].', 4)).toEqual([1]);
    expect(parseSelection('[1, 5]', 4)).toBeUndefined();
    expect(parseSelection('[0]', 4)).toBeUndefined();
    expect(parseSelection('[1.5]', 4)).toBeUndefined();
    expect(parseSelection('["1"]', 4)).toBeUndefined();
    expect(parseSelection('[]', 4)).toBeUndefined();
    expect(parseSelection('no brackets here', 4)).toBeUndefined();
    expect(parseSelection('[1, 2', 4)).toBeUndefined();
    expect(parseSelection('[1, x]', 4)).toBeUndefined();
    expect(parseSelection('{"a": []}', 4)).toBeUndefined();
  });

  it('applies the picks in order, pads from the baseline and drops duplicates', () => {
    const pool = [GOLD, OTHER, THIRD, BASE];
    const baseline = [THIRD, GOLD, OTHER];
    expect(applySelection(baseline, pool, [1, 0], 3)).toEqual([OTHER, GOLD, THIRD]);
    expect(applySelection(baseline, pool, [0, 0], 3)).toEqual([GOLD, THIRD, OTHER]);
    expect(applySelection(baseline, pool, [3], 2)).toEqual([BASE, THIRD]);
  });
});

describe('the selector run', () => {
  it('scores both readings and reports the exact cost and movement', async () => {
    const { rows, samples } = mixedFixture();
    const provider = fakeProvider(MIXED_REPLIES);
    const report = await runSelect({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      samples,
      k: 3,
      maxTokens: 160,
      provider,
    });
    expect(report).toMatchObject({
      arm: 'chat-dev',
      split: 'dev',
      model: 'deepseek-chat',
      k: 3,
      questions: 8,
      eligible: 7,
      trivial: 1,
      calls: 7,
      replayed: 0,
      failed: 1,
      truncated: 1,
      malformed: 1,
      skipped: 0,
      failureCodes: { NL2C_E_LLM_UNAVAILABLE: 1 },
      oracle: { hits: 7, rate: 0.875 },
      touched: { changed: 4, kept: 1, lost: 1, recovered: 2 },
    });
    expect(report.candidates).toBeGreaterThan(30);
    expect(report.baseline.hit['3']).toBe(0.25);
    expect(report.after.hit['3']).toBe(0.375);
    expect(report.baseline.f1['3']).toBeCloseTo(0.125, 10);
    expect(report.after.f1['3']).toBeCloseTo(0.22916666666666663, 10);
    expect(report.delta.f1Pp).toBe(10.42);
    expect(report.delta.ci95Pp).toEqual({ lower: -12.5, upper: 33.33 });
    expect(report.delta.mcnemarP).toBe(1);
    expect(report.delta.discordant).toEqual({ baselineOnly: 1, selectOnly: 2 });
    expect(report.gate).toMatchObject({ deltaPp: 10.42, minDeltaPp: 2, alpha: 0.05, malformed: 1, passed: false });
    expect(report.cost.calls).toBe(7);
    expect(report.cost.promptTokens).toBe(600);
    expect(report.cost.completionTokens).toBe(240);
    expect(report.cost.yuan).toBeCloseTo(6 * 0.00052, 12);
    expect(report.budget.ceiling).toBe(12);
    expect(report.budget.spent).toBeCloseTo(6 * 0.00052, 12);
    expect(report.budget.stoppedAtBudget).toBe(false);
    expect(provider.seen).toHaveLength(7);
    expect(provider.seen[0]).toContain(ask(0));
  });

  it('passes the registered gate when six eligible misses are all recovered', async () => {
    const rows = Array.from({ length: 6 }, (_, index) => row(index));
    const samples = rows.map((_, index) => sample(index, [BASE]));
    const report = await runSelect({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      maxTokens: 160,
      provider: fakeProvider(['[11]']),
    });
    expect(report.questions).toBe(6);
    expect(report.eligible).toBe(6);
    expect(report.oracle).toEqual({ hits: 6, rate: 1 });
    expect(report.baseline.hit['3']).toBe(0);
    expect(report.after.hit['3']).toBe(1);
    expect(report.touched).toEqual({ changed: 6, kept: 0, lost: 0, recovered: 6 });
    expect(report.delta.f1Pp).toBe(66.67);
    expect(report.delta.mcnemarP).toBeCloseTo(0.03125, 10);
    expect(report.gate.passed).toBe(true);
  });

  it('replays from the answer store and stops at the ceiling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'llm-select-store-'));
    const store = openStore<StoredAnswer>(join(dir, 'answers'), PROMPT_VERSION, (parsed, expect) =>
      answerOf(parsed, expect?.model));
    const { rows, samples } = mixedFixture();
    const base = {
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      samples,
      k: 3,
      maxTokens: 160,
      cache: store,
    };
    const first = await runSelect({ ...base, provider: fakeProvider(MIXED_REPLIES) });
    expect(first.calls).toBe(7);
    expect(store.size()).toBe(6);
    // The six answered requests replay at zero; the failed one is asked again and fails again.
    const second = await runSelect({ ...base, provider: fakeProvider([new Error('still down')]) });
    expect(second.replayed).toBe(6);
    expect(second.calls).toBe(1);
    expect(second.failed).toBe(1);
    expect(second.failureCodes).toEqual({ unknown: 1 });
    expect(second.delta.f1Pp).toBe(first.delta.f1Pp);
    // A ceiling spent after one call stops the remaining six.
    const capped = await runSelect({ ...base, cache: undefined, provider: fakeProvider(MIXED_REPLIES), budget: 0.0001 });
    expect(capped.calls).toBe(1);
    expect(capped.skipped).toBe(6);
    expect(capped.budget.stoppedAtBudget).toBe(true);
    expect(capped.budget.ceiling).toBe(0.0001);
    // A zero ceiling buys nothing at all.
    const none = await runSelect({ ...base, cache: undefined, provider: fakeProvider(MIXED_REPLIES), budget: 0 });
    expect(none.calls).toBe(0);
    expect(none.skipped).toBe(7);
    expect(none.delta.f1Pp).toBe(0);
  });

  it('leaves the bill unpriced when the model has no row and allows budget none', async () => {
    const { rows, samples } = mixedFixture();
    const options = {
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      samples,
      k: 3,
      maxTokens: 160,
      provider: fakeProvider(MIXED_REPLIES, 'unpriced-model'),
    };
    const report = await runSelect(options);
    expect(report.cost.yuan).toBeUndefined();
    expect(report.cost.calls).toBe(7);
    expect(report.budget.spent).toBe(0);
    const unlimited = await runSelect({ ...options, budget: 'none' });
    expect(unlimited.cost.calls).toBe(7);
    expect(unlimited.cost.yuan).toBeUndefined();
  });

  it('reads a row with no type map and skips empty-gold rows', async () => {
    const rows = [row(0), row(1, [])];
    const samples = [sample(0, [BASE]), sample(1, [BASE], [])];
    const report = await runSelect({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: {},
      samples,
      k: 3,
      maxTokens: 160,
      provider: fakeProvider(['[1]']),
    });
    expect(report.questions).toBe(1);
    expect(report.eligible).toBe(1);
    expect(report.calls).toBe(1);
    expect(report.touched).toEqual({ changed: 0, kept: 0, lost: 0, recovered: 0 });
    expect(pendingOf({
      rows,
      types: {},
      samples,
      k: 3,
      model: 'deepseek-chat',
      maxTokens: 160,
      store: openStore<StoredAnswer>(mkdtempSync(join(tmpdir(), 'llm-select-pending-nomap-')), PROMPT_VERSION, (parsed, expect) =>
        answerOf(parsed, expect?.model)),
    })).toEqual({ eligible: 1, paid: 0 });

    const empty = await runSelect({
      arm: 'chat-dev',
      split: 'dev',
      rows: [row(0, [])],
      types: { 'a.csv': TYPES },
      samples: [sample(0, [BASE], [])],
      k: 3,
      maxTokens: 160,
      provider: fakeProvider(['[1]']),
    });
    expect(empty.questions).toBe(0);
    expect(empty.oracle).toEqual({ hits: 0, rate: 0 });
    expect(empty.delta.f1Pp).toBe(0);
    expect(empty.gate.passed).toBe(false);
  });

  it('records a reply with no usage and one with a cached prompt count', async () => {
    const rows = [row(0), row(1)];
    const samples = [sample(0, [BASE]), sample(1, [BASE])];
    const report = await runSelect({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      maxTokens: 160,
      provider: fakeProvider([
        { text: '[11]', usage: 'none' },
        { text: '[11]', usage: 'cached' },
      ]),
    });
    expect(report.cost.calls).toBe(2);
    expect(report.cost.promptTokens).toBe(100);
    expect(report.cost.completionTokens).toBe(40);
    expect(report.touched.recovered).toBe(2);
  });

  it('refuses misaligned rows', async () => {
    const { rows, samples } = mixedFixture();
    const options = {
      arm: 'chat-dev',
      split: 'dev',
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      k: 3,
      maxTokens: 160,
      provider: fakeProvider(['[1]']),
    };
    await expect(runSelect({ ...options, rows, samples: samples.slice(1) })).rejects.toThrow(/8 samples for 9 split rows/);
    await expect(runSelect({
      ...options,
      rows: [{ ...row(0), question: 'another question' }],
      samples: [sample(0, [GOLD])],
    })).rejects.toThrow(/sample 0 is not the split row at the same index/);
    expect(() => pendingOf({
      rows,
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      samples: samples.slice(1),
      k: 3,
      model: 'deepseek-chat',
      maxTokens: 160,
      store: openStore<StoredAnswer>(mkdtempSync(join(tmpdir(), 'llm-select-peek-')), PROMPT_VERSION, (parsed, expect) =>
        answerOf(parsed, expect?.model)),
    })).toThrow(/samples for/);
  });
});

describe('the pending quote', () => {
  it('counts eligible questions and the ones already paid for without moving the real store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'llm-select-pending-'));
    const store = openStore<StoredAnswer>(dir, PROMPT_VERSION, (parsed, expect) => answerOf(parsed, expect?.model));
    const { rows, samples } = mixedFixture();
    const peekInput = {
      rows,
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      samples,
      k: 3,
      model: 'deepseek-chat',
      maxTokens: 160,
      store,
    };
    expect(pendingOf(peekInput)).toEqual({ eligible: 7, paid: 0 });
    await runSelect({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      samples,
      k: 3,
      maxTokens: 160,
      provider: fakeProvider(MIXED_REPLIES),
      cache: store,
    });
    const after = pendingOf(peekInput);
    expect(after.eligible).toBe(7);
    expect(after.paid).toBe(6);
  });
});

describe('the CLI', () => {
  it('parses defaults and every flag, refusing a bad one', () => {
    const defaults = parseArgs(['--artifact', 'a.json.gz']);
    expect(defaults).toMatchObject({
      artifact: 'a.json.gz',
      arm: 'frozen-arm',
      k: 3,
      maxTokens: 160,
      budget: 12,
      resamples: 10_000,
      seed: 20_270_101,
    });
    const full = parseArgs([
      '--artifact', 'a.json', '--arm', 'chat-dev', '--cache', 'c', '--metrics', 'm.json',
      '--k', '5', '--max-tokens', '64', '--budget', 'none', '--resamples', '10', '--seed', '7', '--out', 'o.json',
    ]);
    expect(full).toMatchObject({ arm: 'chat-dev', cache: 'c', metrics: 'm.json', k: 5, maxTokens: 64, budget: 'none', resamples: 10, seed: 7, out: 'o.json' });
    expect(parseArgs(['--artifact', 'a.json', '--budget', '2.5']).budget).toBe(2.5);
    expect(() => parseArgs([])).toThrow(/--artifact/);
    expect(() => parseArgs(['--artifact', 'a.json', '--nope', '1'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--artifact', 'a.json', '--k'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--artifact', 'a.json', '--k', '0'])).toThrow(/not a positive whole number/);
    expect(() => parseArgs(['--artifact', 'a.json', '--max-tokens', '1.5'])).toThrow(/not a positive whole number/);
    expect(() => parseArgs(['--artifact', 'a.json', '--budget', 'x'])).toThrow(/not an amount of money or none/);
    expect(() => parseArgs(['--artifact', 'a.json', '--budget', '-1'])).toThrow(/not an amount of money or none/);
  });

  it('summarises a report in one line', async () => {
    const { rows, samples } = mixedFixture();
    const report = await runSelect({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES, 'b.csv': ONE },
      samples,
      k: 3,
      maxTokens: 160,
      provider: fakeProvider(MIXED_REPLIES),
    });
    const line = summaryLine(report);
    expect(line).toContain('nvbench2 llm select [chat-dev]');
    expect(line).toContain('questions 8 eligible 7 trivial 1 calls 7 replayed 0 malformed 1 failed 1 truncated 1 skipped 0');
    expect(line).toContain('oracle 87.50');
    expect(line).toContain('F1@3 12.50 -> 22.92 (+10.42pp, CI [-12.50, 33.33], p 1.00)');
    expect(line).toContain('changed 4 kept 1 lost 1 recovered 2');
    expect(line).toContain('gate fail');
    expect(line).toContain('cost ¥0.0031');
    const negative = summaryLine({ ...report, delta: { ...report.delta, f1Pp: -1.5 }, cost: { ...report.cost, yuan: undefined } });
    expect(negative).toContain('-1.50pp');
    expect(negative).toContain('cost ¥0.0000');
    expect(summaryLine({ ...report, gate: { ...report.gate, passed: true } })).toContain('gate pass');
  });

  function writeCache(): string {
    const dir = mkdtempSync(join(tmpdir(), 'llm-select-cli-'));
    const { rows } = mixedFixture();
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ 'a.csv': TYPES, 'b.csv': ONE }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(rows.map((entry) => ({
      csv_file: entry.csv,
      nl_query: entry.question,
      table_schema: JSON.stringify({
        table_columns: entry.columns,
        column_examples: entry.examples,
        unique_value_counts: entry.counts,
      }),
      gold_answer: JSON.stringify(entry.golds),
    }))));
    return dir;
  }

  it('runs end to end, writing the artifact and printing the summary', async () => {
    const dir = writeCache();
    const artifact = join(dir, 'artifact.json');
    const { rows, samples } = mixedFixture();
    writeFileSync(artifact, JSON.stringify({ split: 'dev', samples }));
    const out = join(dir, 'out', 'report.json');
    const logs: string[] = [];
    const code = await main(
      ['--artifact', artifact, '--arm', 'chat-dev', '--cache', dir, '--out', out, '--budget', '3'],
      {},
      { provider: fakeProvider(MIXED_REPLIES), log: (line) => logs.push(line) },
    );
    expect(code).toBe(0);
    expect(logs[0]).toContain('quote');
    expect(logs[0]).toContain('7 question(s)');
    expect(logs[1]).toContain('nvbench2 llm select [chat-dev]');
    const payload = JSON.parse(readFileSync(out, 'utf8'));
    expect(payload.arm).toBe('chat-dev');
    expect(payload.questions).toBe(8);
    expect(payload.cache).toMatchObject({ hits: 0, misses: 7, corrupt: 0, entries: 6 });
    expect(rows).toHaveLength(9);
  });

  it('prints the full report when no --out is given', async () => {
    const dir = writeCache();
    const artifact = join(dir, 'artifact.json');
    const { samples } = mixedFixture();
    writeFileSync(artifact, JSON.stringify({ split: 'dev', samples }));
    const logs: string[] = [];
    const code = await main(
      ['--artifact', artifact, '--cache', dir, '--budget', '3'],
      {},
      { provider: fakeProvider(MIXED_REPLIES), log: (line) => logs.push(line) },
    );
    expect(code).toBe(0);
    expect(logs[0]).toContain('quote');
    const payload = JSON.parse(logs.slice(1).join('\n'));
    expect(payload.arm).toBe('frozen-arm');
    expect(payload.eligible).toBe(7);
  });

  it('refuses a cold cache, a cold split, a missing artifact and an over-ceiling quote', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'llm-select-cold-'));
    const coldLogs: string[] = [];
    const cold = await main(['--artifact', join(empty, 'a.json'), '--cache', empty], {}, {
      provider: fakeProvider(['[1]']),
      log: (line) => coldLogs.push(line),
    });
    expect(cold).toBe(2);
    expect(coldLogs.join('\n')).toContain('metadata is cold');

    const dir = writeCache();
    const missingSplitLogs: string[] = [];
    const testArtifact = join(dir, 'test-artifact.json');
    writeFileSync(testArtifact, JSON.stringify({ split: 'test', samples: [] }));
    const noSplit = await main(['--artifact', testArtifact, '--cache', dir], {}, {
      provider: fakeProvider(['[1]']),
      log: (line) => missingSplitLogs.push(line),
    });
    expect(noSplit).toBe(2);
    expect(missingSplitLogs.join('\n')).toContain('split is cold');

    const artifact = join(dir, 'artifact.json');
    const { samples } = mixedFixture();
    writeFileSync(artifact, JSON.stringify({ split: 'dev', samples }));
    const refuseLogs: string[] = [];
    const refused = await main(['--artifact', artifact, '--cache', dir, '--budget', '0'], {}, {
      provider: fakeProvider(['[1]']),
      log: (line) => refuseLogs.push(line),
    });
    expect(refused).toBe(2);
    expect(refuseLogs.join('\n')).toContain('over the ¥0.00 ceiling');

    const badArtifactLogs: string[] = [];
    const badArtifact = await main(['--artifact', join(dir, 'missing.json'), '--cache', dir], {}, {
      provider: fakeProvider(['[1]']),
      log: (line) => badArtifactLogs.push(line),
    });
    expect(badArtifact).toBe(2);
    expect(badArtifactLogs.join('\n')).toContain('artifact not found');

    const envLogs: string[] = [];
    const noEnv = await main(['--artifact', artifact, '--cache', dir], {}, {
      log: (line) => envLogs.push(line),
    });
    expect(noEnv).toBe(2);
    expect(envLogs.join('\n')).toContain('LLM_BASE_URL is not set');

    // With no logger the tool writes its error to stdout and still exits 2.
    const silent = await main(['--artifact', join(dir, 'missing.json'), '--cache', dir], {});
    expect(silent).toBe(2);
  });
});
