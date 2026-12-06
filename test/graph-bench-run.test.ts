/**
 * The runner's own edges: argument parsing, formatting, and the two failure shapes a case can take.
 *
 * The numbers this file produces are quoted in reports, so the parts that decide what a number
 * *is* — which arm was asked, whether a missing key refused the run, whether an unexecutable query
 * was counted as a failure rather than as a refusal — are tested here rather than inferred from a
 * dispatch log.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LlmProvider } from '../packages/ai/src/provider.js';
import { createReplayProvider } from '../packages/ai/src/replay.js';
import { pathToFileURL } from 'node:url';
import { formatArm, isMain, main, parseArmArgs, providerOf, runArm } from '../eval/graph/run.js';
import type { ArmReading } from '../eval/graph/run.js';

describe('parseArmArgs', () => {
  it('defaults to the free arm', () => {
    expect(parseArmArgs([])).toEqual({ arm: 'rules', suite: 'cypher', live: false });
  });

  it('reads an arm, a live flag and an output path', () => {
    expect(parseArmArgs(['--arm', 'llm', '--live', '--out', 'x.json'])).toEqual({
      arm: 'llm',
      suite: 'cypher',
      live: true,
      out: 'x.json',
    });
  });

  it('refuses an arm that does not exist', () => {
    expect(() => parseArmArgs(['--arm', 'gpt'])).toThrow(/--arm takes rules, rules-llm, llm or llm-pruned/);
  });

  it('refuses a pruned Cypher arm, which would be the full-schema arm under a second name', () => {
    expect(() => parseArmArgs(['--arm', 'llm-pruned'])).toThrow(/needs --suite sparql/);
    expect(parseArmArgs(['--arm', 'llm-pruned', '--suite', 'sparql', '--live'])).toEqual({
      arm: 'llm-pruned',
      suite: 'sparql',
      live: true,
    });
  });

  it('refuses an argument it does not know, rather than ignoring it', () => {
    // A silently ignored `--lm` would run the free arm and report it as the model's, which is the
    // most expensive kind of typo: the reading looks like a result.
    expect(() => parseArmArgs(['--lm'])).toThrow(/unknown argument/);
  });
});

describe('providerOf', () => {
  it('names no provider for the arm that spends nothing', () => {
    expect(providerOf('rules', {}, 'deepseek-chat')).toBeUndefined();
  });

  it('refuses a model arm with no key instead of calling twenty times without one', () => {
    expect(() => providerOf('llm', {}, 'deepseek-chat')).toThrow(/DEEPSEEK_API_KEY/);
  });

  it('builds a provider from the environment, defaulting the endpoint', () => {
    const provider = providerOf('rules-llm', { DEEPSEEK_API_KEY: 'k' }, 'deepseek-chat');
    expect(provider?.model).toBe('deepseek-chat');
    const explicit = providerOf('rules-llm', { DEEPSEEK_API_KEY: 'k', LLM_BASE_URL: 'http://127.0.0.1:9/v1' }, 'm');
    expect(explicit?.model).toBe('m');
  });
});

describe('formatArm', () => {
  function reading(overrides: Partial<ArmReading> = {}): ArmReading {
    return {
      arm: 'rules',
      suite: 'cypher',
      cases: [
        { id: 'a', category: 'exact', question: 'q', outcome: 'passed', goldRows: 1 },
        { id: 'b', category: 'boolean', question: 'q', outcome: 'failed', goldRows: 1 },
        { id: 'c', category: 'aggregation', question: 'q', outcome: 'rejected', goldRows: 1, errorCode: 'NL2C_E_UNSUPPORTED_QUESTION', error: 'no path through the schema' },
        { id: 'd', category: 'multi-hop', question: 'q', outcome: 'unexecutable', goldRows: 1, error: 'Binder exception: no such table' },
      ],
      passed: 1,
      total: 4,
      answered: 3,
      promptTokens: 10,
      completionTokens: 2,
      yuan: 0,
      byCategory: { exact: { passed: 1, total: 1 }, boolean: { passed: 0, total: 1 }, aggregation: { passed: 0, total: 1 }, 'multi-hop': { passed: 0, total: 1 } },
      ...overrides,
    };
  }

  it('prints one line per case with a mark that says what happened', () => {
    const lines = formatArm(reading()).split('\n');
    expect(lines[0]).toContain('rules: 1/4 agree, 3 answered, 10+2 tokens, ¥0.0000');
    expect(lines[1]).toBe('  exact        1/1');
    expect(lines[5]).toMatch(/^ {2}ok {3}a$/);
    expect(lines[6]).toMatch(/^ {2}miss b$/);
    expect(lines[7]).toBe('  ref  c — no path through the schema');
    expect(lines[8]).toBe('  err  d — Binder exception: no such table');
  });

  it('says a reading is unpriced rather than free when the table has no row for it', () => {
    expect(formatArm(reading({ yuan: undefined }))).toContain('unpriced');
    expect(formatArm(reading({ yuan: undefined, model: 'm' }))).toContain('rules (m)');
  });
});

describe('runArm with an injected provider', () => {
  it('counts an unexecutable query as a failure, and an unreachable provider as a refusal', async () => {
    const provider = createReplayProvider([
      {
        // One question gets a query about a table that does not exist: it answers, and the answer
        // cannot run. That is a failure of the generated query, not a refusal of the question.
        match: 'Does Amit Singh know anyone',
        response: '{"query":"MATCH (n:`Nope`) RETURN n","kind":"TABLE"}',
      },
      {
        match: 'employees who work at Nova_Air',
        response:
          '{"query":"MATCH (p:`Person`)-[:`workAt`]->(o:`Organisation`) WHERE o.`name` = \'Nova_Air\' AND p.`lastName` CONTAINS \'Bravo\' RETURN p.`pid`","kind":"SERIES"}',
      },
    ]);
    const reading = await runArm('rules-llm', { provider, model: 'replay-fixture' });
    const byId = new Map(reading.cases.map((item) => [item.id, item]));
    expect(byId.get('bool-amit-knows-mit-student')?.outcome).toBe('unexecutable');
    expect(byId.get('exact-employees-nova-air-bravo')?.outcome).toBe('passed');
    expect(reading.total).toBe(20);
    expect(reading.promptTokens).toBeGreaterThan(0);
    expect(reading.yuan).toBeUndefined();
    expect(reading.answered).toBeLessThan(reading.total);
  });

  it('counts a question the model could not be asked for as a refusal', async () => {
    // The replay has one fixture, so every other question the rules refuse meets an unreachable
    // provider. That is a refusal with a code, not a crash: the runner keeps going and the column
    // says why.
    const provider = createReplayProvider([
      {
        match: 'employees who work at Nova_Air',
        response:
          '{"query":"MATCH (p:`Person`)-[:`workAt`]->(o:`Organisation`) WHERE o.`name` = \'Nova_Air\' AND p.`lastName` CONTAINS \'Bravo\' RETURN p.`pid`","kind":"SERIES"}',
      },
    ]);
    const reading = await runArm('rules-llm', { provider, model: 'replay-fixture' });
    const amit = reading.cases.find((item) => item.id === 'bool-amit-knows-mit-student');
    expect(amit?.outcome).toBe('rejected');
    expect(amit?.errorCode).toBe('NL2C_E_LLM_UNAVAILABLE');
  });

  it('keeps the statement a refused question produced, so the artifact explains itself', async () => {
    // The reading this guards was bought: a SPARQL dispatch refused nine questions with "the query
    // ran and returned no rows", and the artifact recorded `query: undefined` for every one of
    // them — so the only way to learn what the model had written was to buy the run again. A
    // refusal that does not carry its statement is a number nobody can audit.
    const provider = createReplayProvider([
      {
        // A city that does not exist: the statement is valid, executes, and returns nothing.
        match: 'employees who work at Nova_Air',
        response: '{"query":"MATCH (p:`Place`) WHERE p.`name` = \'Atlantis\' RETURN p.`pid`","kind":"SERIES"}',
      },
    ]);
    const reading = await runArm('rules-llm', { provider, model: 'replay-fixture' });
    const refused = reading.cases.find((item) => item.id === 'exact-employees-nova-air-bravo');
    expect(refused?.outcome).toBe('rejected');
    expect(refused?.errorCode).toBe('NL2C_E_EMPTY_RESULT');
    expect(refused?.query).toContain('Atlantis');
    expect(refused?.kind).toBe('EMPTY');
  });

  it('llm-first asks the model even for a question a rule could place', async () => {
    const provider = createReplayProvider([
      { match: 'How many forums are there with tags', response: '{"query":"MATCH (n:`City`) RETURN count(n) AS c","kind":"SCALAR"}' },
    ]);
    const reading = await runArm('llm', { provider, model: 'replay-fixture' });
    // Every question is offered to the model, so a question with no fixture is a refusal rather
    // than a rule's answer — which is exactly what the arm is supposed to measure.
    expect(reading.cases.every((item) => item.outcome === 'rejected' || item.outcome === 'unexecutable' || item.outcome === 'failed' || item.outcome === 'passed')).toBe(true);
    expect(reading.promptTokens).toBeGreaterThan(0);
  });
});

describe('the pruned arm', () => {
  it('sends a smaller prompt for the same question, on the ontology where pruning is sound', async () => {
    // The wiring, not the rule: `llm-pruned` must reach `pruneSchema` before the prompt is built.
    // A pruning module with a hundred tests and an arm that never calls it is the failure this
    // covers, and it is invisible from the outside — the arm would simply read like the other one.
    const prompts: string[] = [];
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete(request) {
        prompts.push(request.messages[0]?.content ?? '');
        return {
          model: 'recording',
          text: '{"query":"SELECT ?n WHERE { ?s <http://ex/name> ?n }","kind":"TABLE"}',
        };
      },
    };
    await runArm('llm', { provider, suite: 'sparql', model: 'recording' });
    await runArm('llm-pruned', { provider, suite: 'sparql', model: 'recording' });
    expect(prompts).toHaveLength(40);
    const full = prompts.slice(0, 20);
    const pruned = prompts.slice(20);
    expect(pruned.filter((prompt, index) => prompt.length < (full[index] ?? '').length).length).toBeGreaterThanOrEqual(15);
    expect(pruned.every((prompt, index) => prompt.length <= (full[index] ?? '').length)).toBe(true);
  });
});

describe('isMain', () => {
  it('is false without an entry point, and true only for its own url', () => {
    expect(isMain(undefined, 'file:///x.js')).toBe(false);
    expect(isMain('/x.js', pathToFileURL('/x.js').href)).toBe(true);
    expect(isMain('/y.js', pathToFileURL('/x.js').href)).toBe(false);
  });
});

describe('main', () => {
  it('writes the reading it printed when an output path is given', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graph-bench-'));
    try {
      // A nested path, because a clean checkout has no `eval/out` and the first CI dispatch died
      // writing into it.
      const out = join(dir, 'nested', 'rules.json');
      expect(await main(['--arm', 'rules', '--out', out])).toBe(0);
      const written = JSON.parse(readFileSync(out, 'utf8')) as ArmReading;
      expect(written.arm).toBe('rules');
      expect(written.total).toBe(20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a model arm without --live, before spending anything', async () => {
    await expect(main(['--arm', 'llm'])).rejects.toThrow(/pass --live/);
  });
});
