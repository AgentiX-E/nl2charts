import { describe, expect, it } from 'vitest';
import {
  buildExplorationPrompt,
  explore,
  parseAction,
  ACTIONS,
} from '../src/explore.js';
import type { ExploreAction } from '../src/explore.js';
import type { LlmProvider } from '../src/provider.js';

/**
 * APEX-SQL's agentic exploration is a Hypothesis-Verification loop: the agent
 * forms an assumption about an opaque column or value, runs an exploratory query
 * against real data, refines the plan, synthesizes a candidate, then confirms it.
 * The orchestration is provider-agnostic — the model and the executor are injected
 * — so the loop is tested here with real, deterministic in-process providers and
 * executors, never with mocks of our own code.
 */

/** A provider whose reply is decided by the step number. Real object, real interface. */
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

/** A record of every call, so the test can assert what the loop actually did. */
function recordingProvider(replies: readonly string[]): { provider: LlmProvider; prompts: string[] } {
  const prompts: string[] = [];
  let call = 0;
  const provider: LlmProvider = {
    id: 'recording',
    model: 'recording-1',
    async complete(request) {
      prompts.push(request.messages.map((message) => message.content).join('\n'));
      const text = replies[Math.min(call, replies.length - 1)] ?? '';
      call += 1;
      return { text, model: 'recording-1' };
    },
  };
  return { provider, prompts };
}

/** A real executor over a fixed table; records every query it was asked to run. */
function tableExecutor(rows: readonly (readonly unknown[])[], header: readonly string[]) {
  const queries: string[] = [];
  return {
    queries,
    execute: async (sql: string) => {
      queries.push(sql);
      // The exploratory answer is a compact markdown table of the real rows.
      const rendered = [header.join(' | '), ...rows.map((row) => row.join(' | '))].join('\n');
      return { sql, rows, text: rendered };
    },
  };
}

describe('parseAction', () => {
  it.each<[string, ExploreAction]>([
    ['EXPLORE', 'EXPLORE'],
    ['explore: what values does status hold?', 'EXPLORE'],
    ['REFINE', 'REFINE'],
    ['SQL', 'SQL'],
    ['CONFIRM', 'CONFIRM'],
  ])('reads %s as %s', (text, action) => {
    expect(parseAction(text)).toBe(action);
  });

  it('returns null for prose that names no action', () => {
    expect(parseAction('I think the answer is 42')).toBeNull();
    expect(parseAction('SELECT 1')).toBeNull();
    expect(parseAction('')).toBeNull();
  });

  it('tolerates decoration around the action word', () => {
    expect(parseAction('**EXPLORE**')).toBe('EXPLORE');
    expect(parseAction('Action: SQL.')).toBe('SQL');

    // Models frequently bold the action name and then append the query or a colon.
    // The trailing `**` sits before the separator, not at the end of the string, so
    // the outer trim regex cannot remove it — the action label must tolerate it.
    expect(parseAction('**EXPLORE**: SELECT 1')).toBe('EXPLORE');
    expect(parseAction('**EXPLORE** SELECT 1')).toBe('EXPLORE');
    expect(parseAction('**REFINE**: try the other column')).toBe('REFINE');
  });

  it('tolerates a period after the action word when a payload follows', () => {
    // Guide 60 promises `SQL.` is tolerated, and the existing `Action: SQL.` test passes only
    // because the trailing period is trimmed away. A model that writes `SQL. SELECT 1` — a period
    // as punctuation followed by the statement — had the whole reply read as unreadable, ending
    // the exploration loop early. The period must be a separator in its own right.
    expect(parseAction('SQL. SELECT 1')).toBe('SQL');
    expect(parseAction('EXPLORE. SELECT DISTINCT status FROM t')).toBe('EXPLORE');
    expect(parseAction('REFINE. try the other column')).toBe('REFINE');
    expect(parseAction('CONFIRM. the candidate is consistent')).toBe('CONFIRM');
    expect(parseAction('step 2: SQL. SELECT 1')).toBe('SQL');
    expect(parseAction('Action: SQL. SELECT 1')).toBe('SQL');
  });

  it('exposes the exact four-action vocabulary', () => {
    expect(ACTIONS).toEqual(['EXPLORE', 'REFINE', 'SQL', 'CONFIRM']);
  });
});

describe('buildExplorationPrompt', () => {
  it('states the four actions and the current hypothesis', () => {
    const prompt = buildExplorationPrompt('Which status is "completed"?', 'status may be an integer code', [
      { action: 'EXPLORE', text: 'SELECT DISTINCT status FROM orders', observation: '0, 1, 2' },
    ]);
    expect(prompt).toContain('EXPLORE');
    expect(prompt).toContain('REFINE');
    expect(prompt).toContain('SQL');
    expect(prompt).toContain('CONFIRM');
    expect(prompt).toContain('status may be an integer code');
    expect(prompt).toContain('SELECT DISTINCT status FROM orders');
    expect(prompt).toContain('0, 1, 2');
  });

  it('renders a fresh loop with no history without a dangling section', () => {
    const prompt = buildExplorationPrompt('q', '', []);
    expect(prompt).not.toContain('History:');
  });

  it('renders a bare action with no payload on a single line', () => {
    const prompt = buildExplorationPrompt('q', '', [{ action: 'CONFIRM', text: '' }]);
    expect(prompt).toContain('- CONFIRM\n');
    expect(prompt).not.toContain('- CONFIRM:');
  });
});

describe('explore (agentic loop)', () => {
  it('runs an EXPLORE step, refines, then confirms a candidate', async () => {
    const { provider, prompts } = recordingProvider([
      'EXPLORE: SELECT DISTINCT status FROM orders',
      'REFINE: status is stored as integer 1',
      'SQL: SELECT COUNT(*) FROM orders WHERE status = 1',
      'CONFIRM',
    ]);
    const executor = tableExecutor([['0'], ['1'], ['2']], ['status']);
    const result = await explore({
      question: 'How many completed orders?',
      provider,
      execute: executor.execute,
      maxSteps: 8,
    });

    expect(result.steps.map((step) => step.action)).toEqual(['EXPLORE', 'REFINE', 'SQL', 'CONFIRM']);
    // The EXPLORE action carried a query, which the real executor ran once.
    expect(executor.queries).toEqual(['SELECT DISTINCT status FROM orders']);
    expect(result.sql).toBe('SELECT COUNT(*) FROM orders WHERE status = 1');
    expect(result.confirmed).toBe(true);
    // Four model turns plus one exploratory execution happened, all attributed.
    expect(prompts).toHaveLength(4);
  });

  it('runs a markdown-bolded EXPLORE action all the way to the executor', async () => {
    // A model that writes **EXPLORE**: <sql> must reach the executor exactly as a
    // plain EXPLORE does; parseAction alone succeeding is not enough — the loop's
    // extracted payload must be the query, not the decoration.
    const { provider } = recordingProvider([
      '**EXPLORE**: SELECT DISTINCT status FROM orders',
      'CONFIRM',
    ]);
    const executor = tableExecutor([['0'], ['1']], ['status']);
    const result = await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 8,
    });
    expect(result.steps.map((step) => step.action)).toEqual(['EXPLORE', 'CONFIRM']);
    expect(executor.queries).toEqual(['SELECT DISTINCT status FROM orders']);
  });

  it('strips a period separator so the executor receives clean SQL', async () => {
    // A model that writes `EXPLORE. SELECT 1` must reach the executor as `SELECT 1`,
    // not `. SELECT 1`. The action parser and the payload reader must agree on the
    // separator set, or the exploration query is sent with a leading period.
    const provider = scriptedProvider(['EXPLORE. SELECT 1', 'CONFIRM']);
    const executor = tableExecutor([['1']], ['a']);
    const result = await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 4,
    });
    expect(executor.queries).toEqual(['SELECT 1']);
    expect(result.steps.map((step) => step.action)).toEqual(['EXPLORE', 'CONFIRM']);
  });

  it('stops at CONFIRM and does not run extra turns', async () => {
    const { provider } = recordingProvider(['CONFIRM']);
    const executor = tableExecutor([], []);
    const result = await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 8,
    });
    expect(result.steps).toHaveLength(1);
    expect(result.confirmed).toBe(true);
    expect(result.sql).toBe('');
  });

  it('caps the loop at maxSteps and reports it did not confirm', async () => {
    const provider = scriptedProvider(['EXPLORE: SELECT 1']);
    const executor = tableExecutor([['1']], ['a']);
    const result = await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 3,
    });
    expect(result.steps).toHaveLength(3);
    expect(result.confirmed).toBe(false);
    expect(result.reason).toBe('step-limit');
  });

  it('stops when the model emits no recognizable action', async () => {
    const provider = scriptedProvider(['I cannot decide']);
    const executor = tableExecutor([], []);
    const result = await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 8,
    });
    expect(result.reason).toBe('unreadable');
    expect(result.confirmed).toBe(false);
  });

  it('records the observation from an exploratory query into the trace', async () => {
    const provider = scriptedProvider([
      'EXPLORE: SELECT DISTINCT status FROM orders',
      'CONFIRM',
    ]);
    const executor = tableExecutor([['0'], ['1']], ['status']);
    const result = await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 8,
    });
    const exploreStep = result.steps.find((step) => step.action === 'EXPLORE');
    expect(exploreStep?.observation).toContain('status');
    expect(exploreStep?.observation).toContain('1');
  });

  it('does not execute a CONFIRM or REFINE payload as a query', async () => {
    const provider = scriptedProvider([
      'REFINE: SELECT this_looks_like_sql',
      'CONFIRM',
    ]);
    const executor = tableExecutor([], []);
    await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 8,
    });
    expect(executor.queries).toHaveLength(0);
  });

  it('keeps the last synthesized SQL when the loop ends at the step limit', async () => {
    const provider = scriptedProvider([
      'SQL: SELECT count(*) FROM t',
      'EXPLORE: SELECT 1',
    ]);
    const executor = tableExecutor([['1']], ['a']);
    const result = await explore({
      question: 'q',
      provider,
      execute: executor.execute,
      maxSteps: 4,
    });
    expect(result.sql).toBe('SELECT count(*) FROM t');
    expect(result.confirmed).toBe(false);
  });

  it('is deterministic for identical inputs', async () => {
    const run = async () => {
      const provider = scriptedProvider(['EXPLORE: SELECT 1', 'CONFIRM']);
      const executor = tableExecutor([['1']], ['a']);
      return explore({ question: 'q', provider, execute: executor.execute, maxSteps: 8 });
    };
    expect(await run()).toEqual(await run());
  });

  it('rejects a step budget below one rather than looping forever or not at all', async () => {
    const provider = scriptedProvider([]);
    const executor = tableExecutor([], []);
    await expect(
      explore({ question: 'q', provider, execute: executor.execute, maxSteps: 0 }),
    ).rejects.toThrow(/maxSteps >= 1/);
  });
});

/**
 * A weak model that never sees its remaining budget keeps EXPLORE-ing until the
 * ceiling — confirmation collapses. The budget hint is opt-in so the shipped
 * loop is unchanged until an A/B dispatch measures its effect; here we test the
 * hint itself with real in-process providers, no mocks of our own code.
 */
describe('budget-aware convergence hint', () => {
  it('states the remaining step budget when one is supplied', () => {
    const prompt = buildExplorationPrompt('q', '', [], 6);
    expect(prompt).toContain('Steps remaining: 6');
  });

  it('urges convergence in the final two steps and forbids another EXPLORE', () => {
    const prompt = buildExplorationPrompt('q', '', [], 2);
    expect(prompt).toContain('Only 2 step');
    expect(prompt.toLowerCase()).toContain('finish with confirm');
    expect(prompt.toLowerCase()).toContain('do not start another explore');
  });

  it('does not sharpen a late-step prompt when no budget was supplied', () => {
    const prompt = buildExplorationPrompt('q', '', []);
    expect(prompt).not.toMatch(/steps? remaining|only \d+ step/i);
  });

  it('keeps the late-step hint within the one-action-per-turn protocol', () => {
    // Round 277 A/B artifact: asking for SQL *and* CONFIRM in one breath made the
    // frozen weak model emit SQL twice and never CONFIRM (confirmedPct 0%, 20/20
    // at the step limit), while the unhinted loop converged SQL->CONFIRM. The hint
    // must offer a conditional single-action choice, never two actions at once.
    const prompt = buildExplorationPrompt('q', '', [], 2).toLowerCase();
    expect(prompt).toContain('exactly one action');
    expect(prompt).toMatch(/if the candidate sql is already written.*otherwise emit sql/s);
    expect(prompt).not.toMatch(/synthesize the candidate with sql and finish/s);
  });

  it('leaves the default loop without any budget text', async () => {
    const { provider, prompts } = recordingProvider(['EXPLORE: SELECT 1', 'CONFIRM']);
    const executor = tableExecutor([['1']], ['a']);
    await explore({ question: 'q', provider, execute: executor.execute, maxSteps: 8 });
    expect(prompts.every((p) => !/steps? remaining/i.test(p))).toBe(true);
  });

  it('feeds a shrinking budget into every prompt when the hint is on', async () => {
    const { provider, prompts } = recordingProvider(['EXPLORE: SELECT 1', 'REFINE: x', 'CONFIRM']);
    const executor = tableExecutor([['1']], ['a']);
    await explore({ question: 'q', provider, execute: executor.execute, maxSteps: 4, budgetHint: true });
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain('Steps remaining: 4');
    expect(prompts[1]).toContain('Steps remaining: 3');
    expect(prompts[2]).toContain('Steps remaining: 2');
  });

  it('urges CONFIRM on the last turn when the hint is on', async () => {
    const { provider, prompts } = recordingProvider([
      'EXPLORE: SELECT 1',
      'EXPLORE: SELECT 2',
      'CONFIRM',
    ]);
    const executor = tableExecutor([['1']], ['a']);
    await explore({ question: 'q', provider, execute: executor.execute, maxSteps: 3, budgetHint: true });
    expect(prompts[2]).toContain('Only 1 step');
    expect(prompts[2]!.toLowerCase()).toContain('finish with confirm');
  });
});
