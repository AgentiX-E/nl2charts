import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmResponse } from '@agentix-e/nl2charts-ai';
import {
  REPAIR_NOTES,
  main,
  parseArgs,
  pendingOf,
  repairPrompt,
  rulesOfArtifact,
  runRepair,
  summaryLine,
  triggerOf,
  type RepairReport,
} from '../eval/nvbench2/feedback-repair.js';
import { answerOf, DEFAULT_RULES, type StoredAnswer } from '../eval/nvbench2/arm.js';
import { openStore } from '../eval/text2vis/content-store.js';
import type { SplitRow } from '../eval/nvbench2/check.js';
import type { Chart, FieldTypes } from '../eval/nvbench2/judge.js';
import type { FeedbackSample } from '../eval/nvbench2/feedback-probe.js';

const TYPES: FieldTypes = { name: 'category', amount: 'quantitative' };
const Q = 'total amount by name';

const GOLD = { mark: 'bar', encoding: { x: { field: 'name' }, y: { field: 'amount' } } };
const WRONG = { mark: 'line', encoding: { x: { field: 'name' }, y: { field: 'amount' } } };
// E_TYPE_CHANNEL (a quantitative column on color) and E_DUPLICATE_FIELD (amount twice).
const DUP = { mark: 'bar', encoding: { x: { field: 'name' }, y: { field: 'amount' }, color: { field: 'amount' } } };
const AGG = { mark: 'bar', encoding: { x: { field: 'name' }, y: { field: 'amount', aggregate: 'median' } } };
const UNK = { mark: 'bar', encoding: { x: { field: 'nope' }, y: { field: 'amount' } } };

function row(index: number, question: string, golds: unknown[] = [GOLD], columns: string[] = ['name', 'amount'], csv = 'a.csv'): SplitRow {
  return { index, csv, question, golds, columns, examples: {}, counts: {} };
}

function sample(question: string, predictions: readonly unknown[], golds: readonly Chart[] = [GOLD], csv = 'a.csv'): FeedbackSample {
  return { csv, question, predictions, golds };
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

/** The mixed fixture: 7 scored questions, 5 of them triggered, one empty-gold row skipped. */
function mixedFixture(): { rows: SplitRow[]; samples: FeedbackSample[] } {
  // Distinct questions so no two repair requests hash to the same content-addressed key.
  const ask = (index: number): string => `${Q} ${String(index)}`;
  const rows = [
    row(0, ask(0)), // clean hit, no trigger
    row(1, ask(1)), // triggered miss, repair recovers
    row(2, ask(2), [DUP]), // triggered hit (the gold is the rejected chart), repair loses it
    row(3, ask(3)), // triggered miss, malformed reply
    row(4, ask(4)), // triggered miss, truncated reply
    row(5, ask(5)), // triggered miss, failed call
    row(6, ask(6)), // clean miss, no trigger
    row(7, ask(7), []), // empty gold, skipped
  ];
  const samples = [
    sample(ask(0), [GOLD, WRONG]),
    sample(ask(1), [DUP, WRONG]),
    sample(ask(2), [DUP], [DUP]),
    sample(ask(3), [AGG]),
    sample(ask(4), [UNK]),
    sample(ask(5), [AGG]),
    sample(ask(6), [WRONG]),
    sample(ask(7), [DUP], []),
  ];
  return { rows, samples };
}

const MIXED_REPLIES: readonly ScriptedReply[] = [
  JSON.stringify([GOLD]),
  JSON.stringify([WRONG]),
  'not a chart at all',
  { text: '', finishReason: 'length' },
  toNl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'endpoint down'),
];

describe('the trigger', () => {
  it('fires on the first hard error in the top-k and skips non-chart entries', () => {
    expect(triggerOf({ predictions: [], k: 3, row: row(0, Q), types: TYPES })).toBeUndefined();
    expect(triggerOf({ predictions: [[1, 2], 'text', null], k: 3, row: row(0, Q), types: TYPES })).toBeUndefined();
    const hit = triggerOf({ predictions: [WRONG, DUP, UNK], k: 3, row: row(0, Q), types: TYPES });
    expect(hit?.slot).toBe(1);
    expect(hit?.codes).toEqual(['E_TYPE_CHANNEL', 'E_DUPLICATE_FIELD']);
    expect(hit?.chart).toEqual(DUP);
  });

  it('does not fire on a warning-only chart or above the scoring width', () => {
    const warn = { mark: 'bar', encoding: { x: { field: 'name' }, y: { field: 'amount', aggregate: 'sum' }, color: { field: 'extra' } } };
    const three: FieldTypes = { ...TYPES, extra: 'category' };
    expect(triggerOf({ predictions: [warn], k: 3, row: row(0, Q, [GOLD], ['name', 'amount', 'extra']), types: three })).toBeUndefined();
    expect(triggerOf({ predictions: [WRONG, WRONG, WRONG, DUP], k: 3, row: row(0, Q), types: TYPES })).toBeUndefined();
  });
});

describe('the repair prompt', () => {
  it('carries the arm instruction, the rejected chart and one line per code', () => {
    const trigger = triggerOf({ predictions: [DUP], k: 3, row: row(0, Q), types: TYPES });
    expect(trigger).toBeDefined();
    const [system, user] = repairPrompt({ row: row(0, Q), types: TYPES, trigger: trigger!, rules: ['count'] });
    expect(system).toContain('at most 1 charts');
    expect(system).toContain('rows');
    expect(user).toContain(JSON.stringify(DUP));
    expect(user).toContain('E_TYPE_CHANNEL, E_DUPLICATE_FIELD');
    expect(user).toContain(`- E_DUPLICATE_FIELD: ${REPAIR_NOTES.E_DUPLICATE_FIELD}`);
    expect(user).toContain('exactly one corrected chart');
    expect(user).not.toContain('"nope"');
  });
});

describe('the repair run', () => {
  it('scores both readings, keeps the hits it touched and reports the exact cost', async () => {
    const { rows, samples } = mixedFixture();
    const provider = fakeProvider(MIXED_REPLIES);
    const report = await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider,
    });
    expect(report).toMatchObject({
      arm: 'chat-dev',
      split: 'dev',
      model: 'deepseek-chat',
      k: 3,
      questions: 7,
      triggered: 5,
      calls: 5,
      replayed: 0,
      repaired: 2,
      failed: 1,
      truncated: 1,
      malformed: 1,
      skipped: 0,
    });
    expect(report.failureCodes).toEqual({ NL2C_E_LLM_UNAVAILABLE: 1 });
    expect(report.codes).toEqual({ E_TYPE_CHANNEL: 2, E_DUPLICATE_FIELD: 2, E_AGG_ILLEGAL: 2, E_UNKNOWN_FIELD: 1 });
    expect(report.baseline.hit['3']).toBeCloseTo(2 / 7, 10);
    expect(report.after.hit['3']).toBeCloseTo(2 / 7, 10);
    expect(report.delta.f1Pp).toBe(-4.76);
    expect(report.delta.discordant).toEqual({ baselineOnly: 1, repairOnly: 1 });
    expect(report.delta.mcnemarP).toBe(1);
    expect(report.touched).toEqual({ kept: 0, lost: 1, recovered: 1 });
    expect(report.gate).toMatchObject({ deltaPp: -4.76, minDeltaPp: 2, alpha: 0.05, malformed: 1, passed: false });
    expect(report.gate.ciLowerPp).toBeLessThanOrEqual(report.gate.ciLowerPp);
    expect(report.delta.ci95Pp.lower).toBeLessThanOrEqual(report.delta.ci95Pp.upper);
    // Four answered calls at 100 prompt + 40 completion tokens each, the failed one billed nothing.
    expect(report.cost).toEqual({ calls: 5, promptTokens: 400, completionTokens: 160, yuan: 4 * 0.00052 });
    expect(report.budget).toEqual({ ceiling: 12, spent: 4 * 0.00052, stoppedAtBudget: false });
    expect(provider.seen).toHaveLength(5);
    expect(provider.seen[0]).toContain(Q);
  });

  it('passes the registered gate when six triggered misses are all recovered', async () => {
    const rows = Array.from({ length: 6 }, (_, index) => row(index, Q));
    const samples = rows.map(() => sample(Q, [DUP]));
    const report = await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider([JSON.stringify([GOLD])]),
    });
    expect(report.questions).toBe(6);
    expect(report.triggered).toBe(6);
    expect(report.repaired).toBe(6);
    expect(report.baseline.hit['3']).toBe(0);
    expect(report.after.hit['3']).toBe(1);
    expect(report.touched).toEqual({ kept: 0, lost: 0, recovered: 6 });
    expect(report.delta.f1Pp).toBe(100);
    expect(report.delta.mcnemarP).toBeCloseTo(0.03125, 10);
    expect(report.gate.passed).toBe(true);
  });

  it('replays from the answer store and stops at the ceiling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fb-repair-store-'));
    const store = openStore<StoredAnswer>(join(dir, 'answers'), 1, (parsed, expect) => answerOf(parsed, expect?.model));
    const { rows, samples } = mixedFixture();
    const base = {
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      cache: store,
    };
    const first = await runRepair({ ...base, provider: fakeProvider(MIXED_REPLIES) });
    expect(first.calls).toBe(5);
    expect(store.size()).toBe(4);
    // The four answered requests replay at zero; the failed one is asked again and fails again.
    const second = await runRepair({ ...base, provider: fakeProvider([new Error('still down')]) });
    expect(second.replayed).toBe(4);
    expect(second.calls).toBe(1);
    expect(second.failed).toBe(1);
    expect(second.failureCodes).toEqual({ unknown: 1 });
    expect(second.delta.f1Pp).toBe(first.delta.f1Pp);
    // A ceiling spent after one call stops the remaining four.
    const capped = await runRepair({ ...base, cache: undefined, provider: fakeProvider(MIXED_REPLIES), budget: 0.0001 });
    expect(capped.calls).toBe(1);
    expect(capped.skipped).toBe(4);
    expect(capped.budget.stoppedAtBudget).toBe(true);
    expect(capped.budget.ceiling).toBe(0.0001);
    // A zero ceiling buys nothing at all.
    const none = await runRepair({ ...base, cache: undefined, provider: fakeProvider(MIXED_REPLIES), budget: 0 });
    expect(none.calls).toBe(0);
    expect(none.skipped).toBe(5);
    expect(none.repaired).toBe(0);
    expect(none.delta.f1Pp).toBe(0);
  });

  it('leaves the bill unpriced when the model has no row', async () => {
    const { rows, samples } = mixedFixture();
    const report = await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider(MIXED_REPLIES, 'unpriced-model'),
    });
    expect(report.cost.yuan).toBeUndefined();
    expect(report.cost.calls).toBe(5);
    expect(report.budget.spent).toBe(0);
  });

  it('reads a fixture row whose table has no type map and skips the empty-gold rows', async () => {
    const rows = [row(0, Q, [GOLD], [], 'z.csv'), row(1, Q, [], [], 'z.csv')];
    const samples = [sample(Q, [DUP], [GOLD], 'z.csv'), sample(Q, [DUP], [], 'z.csv')];
    const report = await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: {},
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider([JSON.stringify([GOLD])]),
    });
    expect(report.questions).toBe(1);
    expect(report.triggered).toBe(1);
    expect(report.repaired).toBe(1);
    expect(report.touched).toEqual({ kept: 0, lost: 0, recovered: 1 });
    expect(pendingOf({
      rows,
      types: {},
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      model: 'deepseek-chat',
      maxTokens: 600,
      store: openStore<StoredAnswer>(mkdtempSync(join(tmpdir(), 'fb-pending-nomap-')), 1, (parsed, expect) => answerOf(parsed, expect?.model)),
    })).toEqual({ triggered: 1, paid: 0 });

    const empty = await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows: [row(0, Q, [])],
      types: { 'a.csv': TYPES },
      samples: [sample(Q, [DUP], [])],
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider([JSON.stringify([GOLD])]),
    });
    expect(empty.questions).toBe(0);
    expect(empty.delta.f1Pp).toBe(0);
    expect(empty.gate.passed).toBe(false);
  });

  it('records a reply with no usage and one with a cached prompt count', async () => {
    const rows = [row(0, Q), row(1, `${Q} 1`)];
    const samples = [sample(Q, [DUP]), sample(`${Q} 1`, [AGG])];
    const report = await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider([
        { text: JSON.stringify([GOLD]), usage: 'none' },
        { text: JSON.stringify([GOLD]), usage: 'cached' },
      ]),
    });
    expect(report.cost.calls).toBe(2);
    expect(report.cost.promptTokens).toBe(100);
    expect(report.cost.completionTokens).toBe(40);
    expect(report.repaired).toBe(2);
  });

  it('refuses misaligned rows', async () => {
    const { rows, samples } = mixedFixture();
    const options = {
      arm: 'chat-dev',
      split: 'dev',
      types: { 'a.csv': TYPES },
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider([JSON.stringify([GOLD])]),
    };
    await expect(runRepair({ ...options, rows, samples: samples.slice(1) })).rejects.toThrow(/7 samples for 8 split rows/);
    await expect(runRepair({
      ...options,
      rows: [row(0, 'another question')],
      samples: [sample(Q, [GOLD])],
    })).rejects.toThrow(/sample 0 is not the split row at the same index/);
    expect(() => pendingOf({
      rows,
      types: { 'a.csv': TYPES },
      samples: samples.slice(1),
      k: 3,
      rules: DEFAULT_RULES,
      model: 'deepseek-chat',
      maxTokens: 600,
      store: openStore<StoredAnswer>(mkdtempSync(join(tmpdir(), 'fb-peek-')), 1, (parsed, expect) => answerOf(parsed, expect?.model)),
    })).toThrow(/samples for/);
  });
});

describe('the pending quote', () => {
  it('counts triggers and the ones already paid for without moving the real store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fb-pending-'));
    const store = openStore<StoredAnswer>(dir, 1, (parsed, expect) => answerOf(parsed, expect?.model));
    const { rows, samples } = mixedFixture();
    const peekInput = {
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      model: 'deepseek-chat',
      maxTokens: 600,
      store,
    };
    expect(pendingOf(peekInput)).toEqual({ triggered: 5, paid: 0 });
    await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider(MIXED_REPLIES),
      cache: store,
    });
    const after = pendingOf(peekInput);
    expect(after.triggered).toBe(5);
    expect(after.paid).toBe(4);
  });
});

describe('the artifact rules', () => {
  it('uses the product rules when the artifact names none and refuses an unknown one', () => {
    expect(rulesOfArtifact(undefined)).toEqual(DEFAULT_RULES);
    expect(rulesOfArtifact(['count', 'ranks'])).toEqual(['count', 'ranks']);
    expect(() => rulesOfArtifact(['count', 'nope'])).toThrow(/names rule 'nope'/);
  });
});

describe('the CLI', () => {
  it('parses defaults and every flag, refusing a bad one', () => {
    const defaults = parseArgs(['--artifact', 'a.json.gz']);
    expect(defaults).toMatchObject({
      artifact: 'a.json.gz',
      arm: 'frozen-arm',
      metrics: 'eval/nvbench2/metrics.json',
      k: 3,
      maxTokens: 600,
      budget: 12,
      resamples: 10_000,
      seed: 20_270_101,
    });
    expect(defaults.cache).toContain('nvbench2');
    expect('out' in defaults).toBe(false);
    expect(parseArgs([
      '--artifact', 'a.json.gz', '--arm', 'chat-dev', '--cache', '/tmp/c', '--metrics', 'm.json',
      '--k', '5', '--max-tokens', '900', '--budget', '1.21', '--resamples', '200', '--seed', '7', '--out', 'o.json',
    ])).toEqual({
      artifact: 'a.json.gz',
      arm: 'chat-dev',
      cache: '/tmp/c',
      metrics: 'm.json',
      k: 5,
      maxTokens: 900,
      budget: 1.21,
      resamples: 200,
      seed: 7,
      out: 'o.json',
    });
    expect(parseArgs(['--artifact', 'a.json.gz', '--budget', 'none']).budget).toBe('none');
    expect(() => parseArgs([])).toThrow(/--artifact <frozen arm json\[\.gz\]> is required/);
    expect(() => parseArgs(['--other', 'x'])).toThrow(/bad argument '--other'/);
    expect(() => parseArgs(['--artifact'])).toThrow(/bad argument '--artifact'/);
    for (const flag of ['--k', '--max-tokens', '--resamples', '--seed']) {
      expect(() => parseArgs(['--artifact', 'a.json.gz', flag, '0'])).toThrow(/positive whole number/);
      expect(() => parseArgs(['--artifact', 'a.json.gz', flag, '1.5'])).toThrow(/positive whole number/);
    }
    expect(() => parseArgs(['--artifact', 'a.json.gz', '--budget', 'many'])).toThrow(/not an amount of money/);
  });

  it('summarises a report in one line', async () => {
    const { rows, samples } = mixedFixture();
    const report = await runRepair({
      arm: 'chat-dev',
      split: 'dev',
      rows,
      types: { 'a.csv': TYPES },
      samples,
      k: 3,
      rules: DEFAULT_RULES,
      maxTokens: 600,
      provider: fakeProvider(MIXED_REPLIES),
    });
    const line = summaryLine(report);
    expect(line).toContain('nvbench2 feedback repair [chat-dev]: questions 7 triggered 5 calls 5 replayed 0 repaired 2 failed 1 truncated 1 malformed 1 skipped 0');
    expect(line).toContain('F1@3 23.81 -> 19.05 (-4.76pp, CI [');
    expect(line).toContain('kept 0 lost 1 recovered 1');
    expect(line).toContain('gate fail');
    expect(line).toContain('cost ¥0.0021');
    expect(summaryLine({ ...report, gate: { ...report.gate, passed: true } })).toContain('gate pass');
    expect(summaryLine({ ...report, cost: { ...report.cost, yuan: undefined } })).toContain('cost ¥0.0000');
  });

  it('runs the CLI end to end and writes the report, refusing a cold cache or a blown ceiling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fb-repair-cli-'));
    const fixture = (question: string, prediction: unknown, gold: Chart): { row: unknown; sample: FeedbackSample } => ({
      row: {
        csv_file: 'a.csv',
        nl_query: question,
        gold_answer: JSON.stringify([gold]),
        table_schema: JSON.stringify({ table_columns: ['name', 'amount'], column_examples: {} }),
      },
      sample: { csv: 'a.csv', question, predictions: [prediction], golds: [gold] },
    });
    const pair = [fixture(Q, DUP, GOLD)];
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ 'a.csv': TYPES }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(pair.map((entry) => entry.row)));
    const artifact = join(dir, 'arm.json');
    writeFileSync(artifact, JSON.stringify({ split: 'dev', rules: ['count'], samples: pair.map((entry) => entry.sample) }));
    const metrics = join(dir, 'metrics.json');
    writeFileSync(metrics, JSON.stringify({
      arms: { asked: 750, model: 'deepseek-chat', readings: { chat: { rules: ['count', 'ranks', 'corpus', 'corpus2', 'steps'], yuan: 2.82 } } },
    }));
    const out = join(dir, 'out.json');
    const lines: string[] = [];
    const code = await main(
      ['--artifact', artifact, '--arm', 'chat-dev', '--cache', dir, '--metrics', metrics, '--budget', '1.21', '--out', out],
      {},
      { provider: fakeProvider([JSON.stringify([GOLD])]), log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    expect(lines[0]).toContain('quote: 1 of 1 question(s) to buy');
    expect(lines[0]).toContain('¥0.00');
    expect(lines[1]).toContain('nvbench2 feedback repair [chat-dev]: questions 1 triggered 1');
    expect(lines[1]).toContain('gate fail');
    const written = JSON.parse(readFileSync(out, 'utf8')) as RepairReport & { cache: { misses: number; entries: number } };
    expect(written.triggered).toBe(1);
    expect(written.repaired).toBe(1);
    expect(written.cache.entries).toBe(1);
    expect(written.cache.misses).toBe(1);

    // A second dispatch replays from the store at zero and still measures the same reading.
    writeFileSync(out, '');
    const replayLines: string[] = [];
    const replay = await main(
      ['--artifact', artifact, '--arm', 'chat-dev', '--cache', dir, '--metrics', metrics, '--budget', '1.21', '--out', out],
      {},
      { provider: fakeProvider([new Error('must not be called')]), log: (line) => replayLines.push(line) },
    );
    expect(replay).toBe(0);
    expect(replayLines[0]).toContain('0 of 1 question(s) to buy');
    expect(replayLines[1]).toContain('replayed 1');

    // The report to stdout when --out is absent.
    const printed: string[] = [];
    expect(await main(
      ['--artifact', artifact, '--arm', 'chat-dev', '--cache', dir, '--metrics', metrics, '--budget', '1.21'],
      {},
      { provider: fakeProvider([JSON.stringify([GOLD])]), log: (line) => printed.push(line) },
    )).toBe(0);
    expect(JSON.parse(printed[1] as string)).toMatchObject({ arm: 'chat-dev', triggered: 1 });

    // A ceiling under the quote refuses the dispatch before the first call. The fresh sample's chart
    // differs from the one already in the store, so its repair request is not cached.
    const refused: string[] = [];
    const provider = fakeProvider([JSON.stringify([GOLD])]);
    writeFileSync(join(dir, 'fresh.json'), JSON.stringify({
      split: 'dev',
      rules: ['count'],
      samples: [{ csv: 'a.csv', question: Q, predictions: [AGG], golds: [GOLD] }],
    }));
    expect(await main(
      ['--artifact', join(dir, 'fresh.json'), '--cache', dir, '--metrics', metrics, '--budget', '0.001'],
      {},
      { provider, log: (line) => refused.push(line) },
    )).toBe(2);
    expect(refused[0]).toContain('quote: 1 of 1 question(s) to buy');
    expect(refused[1]).toContain('over the ¥0.00 ceiling');
    expect(provider.calls).toBe(0);

    // An unpriced model is refused unless the ceiling is the deliberate `none`.
    expect(await main(
      ['--artifact', artifact, '--cache', dir, '--metrics', metrics, '--budget', '1.21'],
      {},
      { provider: fakeProvider([JSON.stringify([GOLD])], 'unpriced-model'), log: () => undefined },
    )).toBe(2);
    const unpricedLines: string[] = [];
    expect(await main(
      ['--artifact', artifact, '--cache', dir, '--metrics', metrics, '--budget', 'none'],
      {},
      { provider: fakeProvider([JSON.stringify([GOLD])], 'unpriced-model'), log: (line) => unpricedLines.push(line) },
    )).toBe(0);
    expect(unpricedLines[0]).toContain('unpriced (unpriced-model)');

    // An unknown rule in the artifact, a cold cache, a cold split and a missing key are all exit 2.
    writeFileSync(join(dir, 'bad-rules.json'), JSON.stringify({ split: 'dev', rules: ['nope'], samples: pair.map((entry) => entry.sample) }));
    const badRules: string[] = [];
    expect(await main(
      ['--artifact', join(dir, 'bad-rules.json'), '--cache', dir, '--metrics', metrics],
      {},
      { provider: fakeProvider([JSON.stringify([GOLD])]), log: (line) => badRules.push(line) },
    )).toBe(2);
    expect(badRules[0]).toContain("names rule 'nope'");
    const empty = mkdtempSync(join(tmpdir(), 'fb-repair-cold-'));
    const cold: string[] = [];
    expect(await main(
      ['--artifact', artifact, '--cache', empty, '--metrics', metrics],
      {},
      { provider: fakeProvider([JSON.stringify([GOLD])]), log: (line) => cold.push(line) },
    )).toBe(2);
    expect(cold[0]).toContain('metadata is cold');
    writeFileSync(join(empty, 'metadata.json'), JSON.stringify({ 'a.csv': TYPES }));
    const noSplit: string[] = [];
    expect(await main(
      ['--artifact', artifact, '--cache', empty, '--metrics', metrics],
      {},
      { provider: fakeProvider([JSON.stringify([GOLD])]), log: (line) => noSplit.push(line) },
    )).toBe(2);
    expect(noSplit[0]).toContain('split is cold');
    const missingKey: string[] = [];
    expect(await main(
      ['--artifact', artifact, '--cache', dir, '--metrics', metrics],
      {},
      { log: (line) => missingKey.push(line) },
    )).toBe(2);
    expect(missingKey[0]).toContain('LLM_BASE_URL is not set');

    // The default logger writes to stdout.
    const printedOut = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await main(
        ['--artifact', artifact, '--cache', dir, '--metrics', metrics, '--budget', '1.21'],
        {},
        { provider: fakeProvider([JSON.stringify([GOLD])]) },
      )).toBe(0);
      expect(printedOut).toHaveBeenCalled();
    } finally {
      printedOut.mockRestore();
    }
  });
});
