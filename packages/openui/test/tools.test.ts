import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { DENIED_ARGS, QueryArgs, assertQueryArgs, handleToolRequest, toToolSpecs } from '../src/tools.js';

describe('QueryArgs — a closed list, not a suggestion', () => {
  it('accepts a query reference and nothing else', () => {
    const accepted = QueryArgs.accept({ queryRef: 'q1' });
    expect(accepted).toEqual({ ok: true, value: { queryRef: 'q1' } });
  });

  it('carries the optional fields through, with a truncated limit', () => {
    const accepted = QueryArgs.accept({ queryRef: 'q1', question: 'how many?', limit: 12.9, preferredMark: 'line' });
    expect(accepted).toEqual({ ok: true, value: { queryRef: 'q1', question: 'how many?', limit: 12, preferredMark: 'line' } });
  });

  it('refuses every argument name that would carry a statement', () => {
    for (const denied of DENIED_ARGS) {
      const accepted = QueryArgs.accept({ queryRef: 'q1', [denied]: 'select 1' });
      expect(accepted.ok).toBe(false);
      if (!accepted.ok) expect(accepted.problem).toContain(denied);
    }
  });

  it('refuses a value that looks like a statement under an accepted name', () => {
    const accepted = QueryArgs.accept({ queryRef: 'SELECT * FROM orders' });
    expect(accepted.ok).toBe(false);
    if (!accepted.ok) expect(accepted.problem).toContain('looks like a statement');
  });

  it('refuses a question that looks like a statement', () => {
    expect(QueryArgs.accept({ queryRef: 'q1', question: 'delete from orders' }).ok).toBe(false);
  });

  it('refuses a non-object', () => {
    expect(QueryArgs.accept('q1').ok).toBe(false);
    expect(QueryArgs.accept(null).ok).toBe(false);
  });

  it('refuses a missing or blank reference', () => {
    expect(QueryArgs.accept({}).ok).toBe(false);
    expect(QueryArgs.accept({ queryRef: '   ' }).ok).toBe(false);
    expect(QueryArgs.accept({ queryRef: 7 }).ok).toBe(false);
  });

  it('refuses a question that is not a string', () => {
    expect(QueryArgs.accept({ queryRef: 'q1', question: 4 }).ok).toBe(false);
  });

  it('refuses a limit that is not a positive finite number', () => {
    for (const limit of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
      expect(QueryArgs.accept({ queryRef: 'q1', limit }).ok).toBe(false);
    }
  });

  it('refuses a preferred mark that is not a string', () => {
    expect(QueryArgs.accept({ queryRef: 'q1', preferredMark: true }).ok).toBe(false);
  });
});

describe('toToolSpecs — the host shape, in the order it was given', () => {
  it('renames inputSchema to parameters and preserves order', () => {
    const specs = toToolSpecs([
      { name: 'ask_chart', description: 'Draw a chart.', inputSchema: { type: 'object' } },
      { name: 'ask_table', description: 'Show a table.', inputSchema: { type: 'object' } },
    ]);
    expect(specs.map((spec) => spec.name)).toEqual(['ask_chart', 'ask_table']);
    expect(specs[0]?.parameters).toEqual({ type: 'object' });
  });

  it('maps an empty list to an empty list', () => {
    expect(toToolSpecs([])).toEqual([]);
  });
});

describe('handleToolRequest — the boundary a host calls', () => {
  it('answers 200 with the accepted arguments', () => {
    const response = handleToolRequest({ name: 'ask_chart', arguments: { queryRef: 'q1' } });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ tool: 'ask_chart', arguments: { queryRef: 'q1' } });
  });

  it('never echoes a statement in a success body', () => {
    const response = handleToolRequest({ name: 'ask_chart', arguments: { queryRef: 'q1', question: 'population by city' } });
    expect(JSON.stringify(response.body)).not.toMatch(/select/i);
  });

  it('answers 400 for a denied argument, without repeating its value', () => {
    const response = handleToolRequest({ name: 'ask_chart', arguments: { sql: 'select * from orders' } });
    expect(response.status).toBe(400);
    expect(response.body['error']).toBe('TOOL_ARGUMENT_DENIED');
    expect(JSON.stringify(response.body)).not.toContain('orders');
  });

  it('answers 400 for a request that is not an object', () => {
    expect(handleToolRequest('ask_chart').status).toBe(400);
    expect(handleToolRequest(null).status).toBe(400);
  });

  it('answers 400 for a request with no tool name', () => {
    expect(handleToolRequest({ arguments: { queryRef: 'q1' } }).status).toBe(400);
    expect(handleToolRequest({ name: '', arguments: { queryRef: 'q1' } }).status).toBe(400);
  });
});

describe('assertQueryArgs — the same rule as a throw', () => {
  it('returns the value when it is acceptable', () => {
    expect(assertQueryArgs({ queryRef: 'q1' })).toEqual({ queryRef: 'q1' });
  });

  it('names no arguments when the value is not an object at all', () => {
    expect.assertions(2);
    try {
      assertQueryArgs(null);
    } catch (error) {
      expect((error as { details: { arguments: string[] } }).details.arguments).toEqual([]);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_INPUT');
    }
  });

  it('throws the closed-set code when it is not', () => {
    expect.assertions(2);
    try {
      assertQueryArgs({ sql: 'select 1' });
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_INPUT');
    }
  });
});
