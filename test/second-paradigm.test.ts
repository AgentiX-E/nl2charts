/**
 * Red-first contract for the independent second-paradigm reference.
 *
 * DPC needs a reference that is independent of the candidate SQL *and* of the gold
 * answer, so the product can reproduce it on its own data. This test is written
 * before `eval/bird/secondParadigm.ts` exists. It drives the generator through a
 * real scripted `LlmProvider` and a real deterministic executor — no mock of our
 * own code, no network, no credential.
 */
import { describe, expect, it } from 'vitest';
import type { LlmProvider } from '../packages/ai/src/provider.js';
import {
  buildSecondParadigmPrompt,
  deriveSecondParadigmReference,
  extractSecondParadigmSql,
} from '../eval/bird/secondParadigm.js';

/** A provider that answers from a fixed script, one reply per call. Real interface. */
function scriptedProvider(replies: readonly string[]): { provider: LlmProvider; prompts: string[] } {
  let call = 0;
  const prompts: string[] = [];
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'scripted-1',
    async complete(request) {
      prompts.push([...request.messages].map((m) => m.content).join('\n'));
      const text = replies[Math.min(call, replies.length - 1)] ?? '';
      call += 1;
      return { text, model: 'scripted-1' };
    },
  };
  return { provider, prompts };
}

describe('buildSecondParadigmPrompt', () => {
  it('asks for an independent recomputation without leaking the gold SQL or candidate', () => {
    const prompt = buildSecondParadigmPrompt({
      question: 'How many rows?',
      schema: 't(a INTEGER)',
      evidence: 'count means COUNT',
    });
    expect(prompt).toContain('How many rows?');
    expect(prompt).toContain('t(a INTEGER)');
    expect(prompt).toContain('count means COUNT');
    expect(prompt.toLowerCase()).toContain('independently');
    // The defining property: no gold answer is in the prompt.
    expect(prompt).not.toContain('SELECT COUNT(*) FROM t');
  });

  it('omits the evidence line when none is present', () => {
    const prompt = buildSecondParadigmPrompt({ question: 'Q', schema: 's', evidence: '' });
    expect(prompt).not.toContain('Evidence:');
  });
});

describe('extractSecondParadigmSql', () => {
  it('extracts a statement from a markdown fence', () => {
    expect(extractSecondParadigmSql('```sql\nSELECT 1\n```')).toBe('SELECT 1');
  });

  it('extracts a bare statement', () => {
    expect(extractSecondParadigmSql('  SELECT 9;  ')).toBe('SELECT 9;');
  });

  it('returns empty when there is no statement', () => {
    expect(extractSecondParadigmSql('I cannot answer')).toBe('');
    expect(extractSecondParadigmSql('')).toBe('');
  });
});

describe('deriveSecondParadigmReference', () => {
  const base = { question: 'How many rows?', schema: 't(a)', evidence: '' };

  it('uses the provider statement and executes it to obtain independent rows', async () => {
    const { provider } = scriptedProvider(['```sql\nSELECT 3\n```']);
    const executed: string[] = [];
    const executor = async (_db: string, sql: string) => {
      executed.push(sql);
      return { ok: true, rows: sql === 'SELECT 3' ? [[3]] : [], columns: [] };
    };
    const ref = await deriveSecondParadigmReference({
      ...base,
      provider,
      execute: executor,
      db: 'db1',
    });
    expect(ref).toEqual([[3]]);
    expect(executed).toEqual(['SELECT 3']);
  });

  it('retries when the independent statement fails to execute, up to maxAttempts', async () => {
    // First attempt writes an unexecutable statement; second succeeds.
    const { provider } = scriptedProvider(['SELECT BAD', 'SELECT 7']);
    const executor = async (_db: string, sql: string) =>
      sql === 'SELECT BAD'
        ? { ok: false, rows: [], columns: [] }
        : { ok: true, rows: [[7]], columns: [] };
    const ref = await deriveSecondParadigmReference({
      ...base,
      provider,
      execute: executor,
      db: 'db1',
      maxAttempts: 2,
      temperature: 0.3,
    });
    expect(ref).toEqual([[7]]);
  });

  it('returns empty rows when every attempt fails — never fabricates a reference', async () => {
    const { provider } = scriptedProvider(['SELECT BAD', 'SELECT WORSE']);
    const executor = async () => ({ ok: false, rows: [], columns: [] });
    const ref = await deriveSecondParadigmReference({
      ...base,
      provider,
      execute: executor,
      db: 'db1',
      maxAttempts: 2,
    });
    expect(ref).toEqual([]);
  });

  it('skips replies with no SQL without spending an execution', async () => {
    const { provider } = scriptedProvider(['no sql here']);
    let calls = 0;
    const executor = async () => {
      calls += 1;
      return { ok: true, rows: [[1]], columns: [] };
    };
    const ref = await deriveSecondParadigmReference({
      ...base,
      provider,
      execute: executor,
      db: 'db1',
    });
    expect(ref).toEqual([]);
    expect(calls).toBe(0);
  });

  it('treats a zero maxAttempts as one attempt (a total function)', async () => {
    const { provider } = scriptedProvider(['SELECT 5']);
    const executor = async () => ({ ok: true, rows: [[5]], columns: [] });
    const ref = await deriveSecondParadigmReference({
      ...base,
      provider,
      execute: executor,
      db: 'db1',
      maxAttempts: 0,
    });
    expect(ref).toEqual([[5]]);
  });
});
