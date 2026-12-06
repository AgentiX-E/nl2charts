/**
 * The credentialed producer that closes the DPC/APEX replication loop.
 *
 * Red-first contract: this file is written before `eval/bird/produce.ts` exists.
 * It drives the producer through real in-process providers and real deterministic
 * executors — no mocks of our own code. The producer's job is to turn a question
 * set plus an injected LLM and a injected SQL executor into the two artifacts the
 * readouts already know how to score, carrying *real executed rows* so that the
 * bipartite-set F1 is computed on data and not on fiction.
 */
import { describe, expect, it } from 'vitest';
import type { LlmProvider } from '../packages/ai/src/provider.js';
import {
  buildSqlCandidatePrompt,
  extractSql,
  judgeRows,
  produceApexArtifact,
  produceDpcArtifact,
  toProduceQuestions,
  type ProduceQuestion,
} from '../eval/bird/produce.js';
import type { BirdQuestion, BirdTable } from '../eval/bird/data.js';

/** A provider that answers from a fixed script, one reply per call. Real interface. */
function scriptedProvider(replies: readonly string[]): { provider: LlmProvider; calls: number[] } {
  let call = 0;
  const seen: number[] = [];
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'scripted-1',
    async complete(request) {
      seen.push(request.purpose === undefined ? -1 : 0);
      const text = replies[Math.min(call, replies.length - 1)] ?? '';
      call += 1;
      return { text, model: 'scripted-1' };
    },
  };
  return { provider, calls: seen };
}

/** A deterministic in-memory executor keyed by SQL text. */
function keyedExecutor(table: Readonly<Record<string, readonly (readonly unknown[])[]>>) {
  const queries: string[] = [];
  return {
    queries,
    run: async (_db: string, sql: string) => {
      queries.push(sql);
      return { ok: true, rows: table[sql] ?? [], columns: [] };
    },
  };
}

function question(overrides: Partial<ProduceQuestion> = {}): ProduceQuestion {
  return {
    id: 'q1',
    db: 'db1',
    question: 'How many rows?',
    evidence: '',
    schema: 't(a INTEGER)',
    goldSql: 'SELECT COUNT(*) FROM t',
    goldRows: [[3]],
    ...overrides,
  };
}

describe('extractSql', () => {
  it('strips a markdown code fence and returns the statement', () => {
    expect(extractSql('```sql\nSELECT 1\n```')).toBe('SELECT 1');
  });

  it('keeps a bare statement verbatim apart from surrounding whitespace', () => {
    expect(extractSql('  SELECT 1;  ')).toBe('SELECT 1;');
  });

  it('returns empty for an empty or non-statement reply', () => {
    expect(extractSql('')).toBe('');
    expect(extractSql('I cannot answer.')).toBe('');
    expect(extractSql('```sql\n```')).toBe('');
  });
});

describe('buildSqlCandidatePrompt', () => {
  it('carries the question, schema and evidence so a candidate can be grounded', () => {
    const prompt = buildSqlCandidatePrompt(question({ evidence: 'count means COUNT', schema: 't(a)' }));
    expect(prompt).toContain('How many rows?');
    expect(prompt).toContain('t(a)');
    expect(prompt).toContain('count means COUNT');
    expect(prompt.toLowerCase()).toContain('sql');
  });
});

describe('judgeRows', () => {
  it('matches gold rows by multiset regardless of order', () => {
    expect(judgeRows([[1], [2]], [[2], [1]])).toBe(true);
  });

  it('rejects a different result', () => {
    expect(judgeRows([[1]], [[2]])).toBe(false);
  });
});

describe('toProduceQuestions', () => {
  const rows: BirdQuestion[] = [
    { question_id: 1, db_id: 'db1', question: 'Q1', evidence: 'e1', SQL: 'SELECT 1', difficulty: 'simple' },
    { question_id: 2, db_id: 'db2', question: 'Q2', evidence: '', SQL: 'SELECT 2', difficulty: 'moderate' },
  ];
  const tables = new Map<string, BirdTable>([
    ['db1', { db_id: 'db1', tableNames: ['t'], tableNamesReadable: ['t'], columnNames: [[0, 'a']], columnNamesReadable: [[0, 'a']], columnTypes: ['integer'], foreignKeys: [] }],
    ['db2', { db_id: 'db2', tableNames: ['u'], tableNamesReadable: ['u'], columnNames: [[0, 'b']], columnNamesReadable: [[0, 'b']], columnTypes: ['text'], foreignKeys: [] }],
  ]);
  const gold = new Map<number, readonly (readonly unknown[])[]>([[1, [[1]]], [2, [[2]]]]);

  it('maps questions to producer inputs with schema, gold sql and gold rows', () => {
    const out = toProduceQuestions(rows, tables, gold);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ id: '1', db: 'db1', question: 'Q1', evidence: 'e1', goldSql: 'SELECT 1' });
    expect(out[0]!.schema).toContain('t');
    expect(out[0]!.goldRows).toEqual([[1]]);
  });

  it('honours a positive limit and skips questions without a gold result', () => {
    const out = toProduceQuestions(rows, tables, gold, 1);
    expect(out).toHaveLength(1);
    const missingGold = toProduceQuestions(rows, tables, new Map());
    expect(missingGold).toHaveLength(0);
  });

  it('uses an empty schema when a database has no table descriptor', () => {
    const out = toProduceQuestions(rows, new Map(), gold, 1);
    expect(out[0]!.schema).toBe('');
  });
});

describe('produceDpcArtifact', () => {
  it('captures real executed rows for every candidate and builds a paired case', async () => {
    const replies = ['SELECT 3', 'SELECT 3', 'SELECT 9'];
    const { provider } = scriptedProvider(replies);
    const execute = keyedExecutor({ 'SELECT 3': [[3]], 'SELECT 9': [[9]] });
    const artifact = await produceDpcArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      reference: async () => [[3]],
      candidatesPerQuestion: 3,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(artifact.kind).toBe('bird-dpc');
    expect(artifact.cases).toHaveLength(1);
    const c = artifact.cases[0]!;
    expect(c.reference).toEqual([[3]]);
    expect(c.candidates).toHaveLength(3);
    expect(c.candidates[0]!.rows).toEqual([[3]]);
    expect(c.candidates[0]!.correct).toBe(true);
    expect(c.candidates[2]!.correct).toBe(false);
    expect(c.shipped).toBe('SELECT 3');
  });

  it('skips a question whose reference paradigm produced no rows', async () => {
    const { provider } = scriptedProvider(['SELECT 1']);
    const execute = keyedExecutor({ 'SELECT 1': [[1]] });
    const artifact = await produceDpcArtifact({
      questions: [question(), question({ id: 'q2' })],
      provider,
      execute: execute.run,
      reference: async (q) => (q.id === 'q1' ? [[1]] : []),
      candidatesPerQuestion: 1,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(artifact.cases).toHaveLength(1);
    expect(artifact.cases[0]!.id).toBe('q1');
  });

  it('keeps only candidates that actually executed', async () => {
    const { provider } = scriptedProvider(['SELECT OK', 'SELECT BAD']);
    const execute = {
      run: async (_db: string, sql: string) =>
        sql === 'SELECT BAD' ? { ok: false, rows: [], columns: [] } : { ok: true, rows: [[1]], columns: [] },
    };
    const artifact = await produceDpcArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      reference: async () => [[1]],
      candidatesPerQuestion: 2,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(artifact.cases[0]!.candidates).toHaveLength(1);
  });

  it('drops replies with no SQL statement', async () => {
    const { provider } = scriptedProvider(['I cannot write SQL']);
    const execute = keyedExecutor({});
    const artifact = await produceDpcArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      reference: async () => [[1]],
      candidatesPerQuestion: 1,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(artifact.cases).toHaveLength(0);
  });

  it('skips a question when every candidate fails to execute', async () => {
    const { provider } = scriptedProvider(['SELECT BAD']);
    const execute = { run: async () => ({ ok: false, rows: [], columns: [] }) };
    const artifact = await produceDpcArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      reference: async () => [[1]],
      candidatesPerQuestion: 1,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(artifact.cases).toHaveLength(0);
  });

  it('refuses a zero candidate budget', async () => {
    const { provider } = scriptedProvider([]);
    const execute = keyedExecutor({});
    await expect(
      produceDpcArtifact({
        questions: [question()],
        provider,
        execute: execute.run,
        reference: async () => [[1]],
        candidatesPerQuestion: 0,
        recordedAt: '2026-12-05T00:00:00.000Z',
      }),
    ).rejects.toThrow('candidatesPerQuestion >= 1');
  });

  it('draws candidates at increasing temperatures so the pool is diverse', async () => {
    const temperatures: (number | null | undefined)[] = [];
    const provider: LlmProvider = {
      id: 'recording', model: 'r-1',
      async complete(request) {
        temperatures.push(request.temperature);
        return { text: 'SELECT 1', model: 'r-1' };
      },
    };
    const execute = keyedExecutor({ 'SELECT 1': [[1]] });
    await produceDpcArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      reference: async () => [[1]],
      candidatesPerQuestion: 3,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    // First candidate is the deterministic shipped draw; later ones are sampled
    // hotter so a training-free consistency selector has a real pool to choose from.
    expect(temperatures).toEqual([0, 0.4, 0.8]);
  });
});

describe('produceApexArtifact', () => {
  it('runs a bounded exploration and records a scored trace', async () => {
    // First reply is the shipped baseline (one direct call), then the loop.
    const { provider } = scriptedProvider([
      'SELECT 3',
      'EXPLORE: SELECT COUNT(*) FROM t',
      'REFINE: the count is a single row',
      'SQL: SELECT 3',
      'CONFIRM',
    ]);
    const execute = keyedExecutor({ 'SELECT COUNT(*) FROM t': [[3]], 'SELECT 3': [[3]] });
    const artifact = await produceApexArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      maxSteps: 6,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(artifact.kind).toBe('bird-apex');
    expect(artifact.traces).toHaveLength(1);
    const t = artifact.traces[0]!;
    expect(t.confirmed).toBe(true);
    expect(t.correct).toBe(true);
    expect(t.shippedCorrect).toBe(true);
    expect(t.actions).toEqual(['EXPLORE', 'REFINE', 'SQL', 'CONFIRM']);
    expect(t.steps).toBe(4);
  });

  it('scores a trace whose final candidate is wrong against shipped', async () => {
    const { provider } = scriptedProvider(['SELECT 3', 'EXPLORE: SELECT 1', 'SQL: SELECT 9', 'CONFIRM']);
    const execute = keyedExecutor({ 'SELECT 1': [[1]], 'SELECT 9': [[9]], 'SELECT 3': [[3]], 'SELECT COUNT(*) FROM t': [[3]] });
    const artifact = await produceApexArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      maxSteps: 5,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    const t = artifact.traces[0]!;
    expect(t.correct).toBe(false);
    expect(t.shippedCorrect).toBe(true);
    expect(t.steps).toBe(3);
  });

  it('passes the opt-in budget hint into the exploration prompts', async () => {
    const prompts: string[] = [];
    let call = 0;
    const replies = ['SELECT 3', 'EXPLORE: SELECT COUNT(*) FROM t', 'SQL: SELECT 3', 'CONFIRM'];
    const provider: LlmProvider = {
      id: 'recording', model: 'recording-1',
      async complete(request) {
        prompts.push(request.messages.map((m) => m.content).join('\n'));
        return { text: replies[Math.min(call++, replies.length - 1)] ?? '', model: 'recording-1' };
      },
    };
    const execute = keyedExecutor({ 'SELECT COUNT(*) FROM t': [[3]], 'SELECT 3': [[3]] });
    await produceApexArtifact({
      questions: [question()], provider, execute: execute.run, maxSteps: 5,
      recordedAt: '2026-12-05T00:00:00.000Z', budgetHint: true,
    });
    // The shipped baseline is call 0; the loop's prompts (calls 1..3) carry the budget.
    expect(prompts.slice(1).some((p) => p.includes('Steps remaining:'))).toBe(true);
  });

  it('keeps the default exploration prompts free of any budget text', async () => {
    const prompts: string[] = [];
    let call = 0;
    const replies = ['SELECT 3', 'EXPLORE: SELECT COUNT(*) FROM t', 'SQL: SELECT 3', 'CONFIRM'];
    const provider: LlmProvider = {
      id: 'recording', model: 'recording-1',
      async complete(request) {
        prompts.push(request.messages.map((m) => m.content).join('\n'));
        return { text: replies[Math.min(call++, replies.length - 1)] ?? '', model: 'recording-1' };
      },
    };
    const execute = keyedExecutor({ 'SELECT COUNT(*) FROM t': [[3]], 'SELECT 3': [[3]] });
    await produceApexArtifact({
      questions: [question()], provider, execute: execute.run, maxSteps: 5,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(prompts.some((p) => p.includes('Steps remaining:'))).toBe(false);
  });

  it('marks shipped incorrect when the baseline wrote no SQL, and truncates long observations', async () => {
    const many = Array.from({ length: 25 }, (_, i) => [i]);
    const { provider } = scriptedProvider([
      'no sql here', // shipped baseline: unreadable
      `EXPLORE: SELECT * FROM t`,
      'SQL: SELECT 3',
      'CONFIRM',
    ]);
    const execute = keyedExecutor({ 'SELECT * FROM t': many, 'SELECT 3': [[3]] });
    const artifact = await produceApexArtifact({
      questions: [question()],
      provider,
      execute: execute.run,
      maxSteps: 6,
      recordedAt: '2026-12-05T00:00:00.000Z',
    });
    const t = artifact.traces[0]!;
    expect(t.shippedCorrect).toBe(false);
    expect(t.confirmed).toBe(true);
    // The long observation is folded back into the next prompt without throwing.
    expect(t.steps).toBe(3);
  });
});
