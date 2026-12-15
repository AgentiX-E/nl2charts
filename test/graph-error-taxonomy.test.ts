/**
 * The engine-error taxonomy and the zero-call ceiling of `error-rewrite`.
 *
 * The twelve frozen engine failures are the evidence the inventory reads; the taxonomy is pinned to
 * eight classes and thirty-two unique codes, and the ceiling arithmetic is pinned to the corpus
 * denominator so a later round cannot re-propose the mechanism as a paid dispatch without a number.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ERROR_REWRITE_CRITERION_PP,
  GRAPH_ERROR_CLASSES,
  GRAPH_ERROR_CODES,
  classifyGraphError,
  inventoryErrorRewrite,
  main,
  readShardReadings,
} from '../eval/graph/error-taxonomy.js';
import type { ErrorInventoryReading } from '../eval/graph/error-taxonomy.js';

const MEASURED: readonly (readonly [string, string, boolean])[] = [
  ['Variable `Company` not defined (line 1, column 136 (offset: 135))', 'reference.variable', true],
  ['In a WITH/RETURN with DISTINCT or an aggregation, it is not possible to access variables declared before the WITH/RETURN: c', 'scope.distinct-variable', true],
  ['In a WITH/RETURN with DISTINCT or an aggregation, it is not possible to access variables declared before the WITH/RETURN: l', 'scope.distinct-variable', true],
  ["Invalid input 'an': expected an expression, ',' or '}' (line 1, column 95 (offset: 94))", 'syntax.invalid-input', true],
  ["Invalid input 'an': expected an expression, ',' or '}' (line 1, column 70 (offset: 69))", 'syntax.invalid-input', true],
  ['Query cannot conclude with WITH (must be a RETURN clause, a FINISH clause, an update clause, a unit subquery call, or a procedure call with no YIELD).', 'scope.terminal-with', true],
  ['In a WITH/RETURN with DISTINCT or an aggregation, it is not possible to access variables declared before the WITH/RETURN: c2', 'scope.distinct-variable', true],
  ['http://127.0.0.1:7474 did not answer: The operation was aborted due to timeout', 'resource.timeout', false],
  ['In a WITH/RETURN with DISTINCT or an aggregation, it is not possible to access variables declared before the WITH/RETURN: c', 'scope.distinct-variable', true],
  ['In a WITH/RETURN with DISTINCT or an aggregation, it is not possible to access variables declared before the WITH/RETURN: p0', 'scope.distinct-variable', true],
  ["Invalid input 's': expected an expression, ',' or '}' (line 1, column 84 (offset: 83))", 'syntax.invalid-input', true],
  ['Variable `hasHeadOfState` not defined (line 1, column 82 (offset: 81))', 'reference.variable', true],
];

describe('the 8-class / 32-code taxonomy', () => {
  it('has exactly eight classes and thirty-two codes, four per class, all unique', () => {
    expect(GRAPH_ERROR_CLASSES).toHaveLength(8);
    expect(GRAPH_ERROR_CODES).toHaveLength(32);
    expect(new Set(GRAPH_ERROR_CODES.map((entry) => entry.code)).size).toBe(32);
    for (const name of GRAPH_ERROR_CLASSES) {
      expect(GRAPH_ERROR_CODES.filter((entry) => entry.class === name), name).toHaveLength(4);
    }
  });

  it('classifies every measured engine failure into the expected code', () => {
    for (const [message, code, rewritable] of MEASURED) {
      const diagnosis = classifyGraphError(message);
      expect(diagnosis.code, message).toBe(code);
      expect(diagnosis.rewritable, message).toBe(rewritable);
      expect(diagnosis.diagnosis.length, message).toBeGreaterThan(20);
    }
  });

  it('keeps timeout, connection, auth and unknown failures non-rewritable', () => {
    expect(classifyGraphError('Connection refused').rewritable).toBe(false);
    expect(classifyGraphError('Unauthorized: credentials rejected').rewritable).toBe(false);
    expect(classifyGraphError('UnknownError: internal error').code).toBe('availability.engine');
    // An unclassified sentence lands in the non-rewritable availability bucket rather than in a
    // rewritable class that would spend a call on a failure nothing is known about.
    const unknown = classifyGraphError('something nobody has seen before');
    expect(unknown).toMatchObject({ class: 'availability', code: 'availability.engine', rewritable: false });
  });

  it('classifies the other syntax, reference, typing, pattern and aggregation families', () => {
    expect(classifyGraphError('Single quotes are not closed')).toMatchObject({ code: 'syntax.unclosed-literal' });
    expect(classifyGraphError('Unexpected token')).toMatchObject({ code: 'syntax.unexpected-token' });
    expect(classifyGraphError('Invalid syntax near clause')).toMatchObject({ code: 'syntax.invalid-clause' });
    expect(classifyGraphError('Subquery must return a variable')).toMatchObject({ code: 'scope.subquery-return' });
    expect(classifyGraphError('Variable x already declared')).toMatchObject({ code: 'scope.variable-shadow' });
    expect(classifyGraphError('Property foo does not exist')).toMatchObject({ code: 'reference.property' });
    expect(classifyGraphError('Label Ghost not found')).toMatchObject({ code: 'reference.label' });
    expect(classifyGraphError('Relationship type R not found')).toMatchObject({ code: 'reference.relationship' });
    expect(classifyGraphError('Type mismatch on operand')).toMatchObject({ code: 'typing.mismatch' });
    expect(classifyGraphError('Expected a STRING but got INT')).toMatchObject({ code: 'typing.expected-type' });
    expect(classifyGraphError('Arithmetic error: division by zero')).toMatchObject({ code: 'typing.arithmetic' });
    expect(classifyGraphError('cannot convert value')).toMatchObject({ code: 'typing.conversion' });
    expect(classifyGraphError('Relationship R is not defined between A and B')).toMatchObject({ code: 'pattern.relationship' });
    expect(classifyGraphError('Invalid relationship pattern')).toMatchObject({ code: 'pattern.syntax' });
    expect(classifyGraphError('invalid quantifier range')).toMatchObject({ code: 'pattern.quantifier' });
    expect(classifyGraphError('pattern not allowed here')).toMatchObject({ code: 'pattern.clause' });
    expect(classifyGraphError('variable must appear in the GROUP BY clause')).toMatchObject({ code: 'aggregation.grouping' });
    expect(classifyGraphError('Aggregation not allowed here')).toMatchObject({ code: 'aggregation.nested' });
    expect(classifyGraphError('ORDER BY aggregate is not supported')).toMatchObject({ code: 'aggregation.order' });
    expect(classifyGraphError('aggregating expression with WITH')).toMatchObject({ code: 'aggregation.projection' });
    expect(classifyGraphError('Out of memory')).toMatchObject({ code: 'resource.memory', rewritable: false });
    expect(classifyGraphError('DeadlockDetected')).toMatchObject({ code: 'resource.deadlock', rewritable: false });
    expect(classifyGraphError('Transaction was Terminated')).toMatchObject({ code: 'resource.cancelled', rewritable: false });
    expect(classifyGraphError('http://x did not answer')).toMatchObject({ code: 'availability.connection' });
    expect(classifyGraphError('DatabaseUnavailable')).toMatchObject({ code: 'availability.service' });
    expect(classifyGraphError('authentication failed')).toMatchObject({ code: 'availability.auth' });
    expect(classifyGraphError('Neo.DatabaseError.General.UnknownError')).toMatchObject({ code: 'availability.engine' });
  });
});

function reading(graph: string, details: ErrorInventoryReading['details']): ErrorInventoryReading {
  return { graph, details };
}

describe('inventoryErrorRewrite — the ceiling before any call', () => {
  it('counts engine errors only, classifies each and computes both ceilings', () => {
    const inventory = inventoryErrorRewrite(
      [
        reading('g', [
          { qid: 'q1', errorCode: 'NL2C_E_ENGINE_FAILED', error: "Invalid input 'x'", passes: 0 },
          { qid: 'q2', errorCode: 'NL2C_E_ENGINE_FAILED', error: 'operation timeout', passes: 1 },
          { qid: 'q3', errorCode: 'NL2C_E_EMPTY_RESULT', error: 'no rows' },
          { qid: 'q4', errorCode: 'NL2C_E_INVALID_INPUT', error: 'bad reply' },
        ]),
      ],
      100,
    );
    expect(inventory.engineErrors).toBe(2);
    expect(inventory.rewritable).toBe(1);
    expect(inventory.byClass.syntax).toBe(1);
    expect(inventory.byClass.resource).toBe(1);
    expect(inventory.engineCeilingPp).toBeCloseTo(2, 9);
    expect(inventory.rewritableCeilingPp).toBeCloseTo(1, 9);
    expect(inventory.criterionPp).toBe(ERROR_REWRITE_CRITERION_PP);
    expect(inventory.criterionReachable).toBe(true);
    expect(inventory.entries[0]).toMatchObject({ graph: 'g', qid: 'q1', passes: 0 });
  });

  it('reports the criterion unreachable when the denominator dilutes the ceiling', () => {
    const entries = Array.from({ length: 12 }, (_, index) => ({
      qid: `q${String(index)}`,
      errorCode: 'NL2C_E_ENGINE_FAILED',
      error: "Invalid input 'x'",
    }));
    const inventory = inventoryErrorRewrite([reading('g', entries)], 2348);
    expect(inventory.engineCeilingPp).toBeCloseTo((12 / 2348) * 100, 9);
    expect(inventory.criterionReachable).toBe(false);
  });

  it('treats a missing error sentence as an empty string without inventing a rewritable class', () => {
    const inventory = inventoryErrorRewrite(
      [reading('g', [{ qid: 'q1', errorCode: 'NL2C_E_ENGINE_FAILED' }])],
      100,
    );
    expect(inventory.entries[0]?.error).toBe('');
    expect(inventory.entries[0]?.diagnosis.class).toBe('availability');
    expect(inventory.rewritable).toBe(0);
    expect(inventory.entries[0]?.passes).toBeUndefined();
  });

  it('reports zero ceilings for an empty denominator instead of dividing by zero', () => {
    const inventory = inventoryErrorRewrite([], 0);
    expect(inventory.engineCeilingPp).toBe(0);
    expect(inventory.rewritableCeilingPp).toBe(0);
    expect(inventory.criterionReachable).toBe(false);
  });
});

describe('the inventory command line', () => {
  it('reads every real shard, prints the ceiling and writes the JSON', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'error-taxonomy-'));
    writeFileSync(
      join(directory, 'real-a.json'),
      JSON.stringify(reading('a', [{ qid: 'q1', errorCode: 'NL2C_E_ENGINE_FAILED', error: 'timeout' }])),
    );
    writeFileSync(join(directory, 'notes.json'), '{}');
    const out = join(directory, 'inventory.json');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(readShardReadings(directory)).toHaveLength(1);
    await main(['--shards', directory, '--total', '1000', '--out', out]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('1 engine errors of 1000'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('criterion unreachable'));
    const written = JSON.parse(readFileSync(out, 'utf8')) as { engineErrors: number; criterionReachable: boolean };
    expect(written).toMatchObject({ engineErrors: 1, criterionReachable: false });
    log.mockRestore();
  });

  it('refuses a missing shard directory or a non-positive total with the usage line', async () => {
    await expect(main([])).rejects.toThrow(/usage: error-taxonomy/);
    await expect(main(['--shards', '/tmp', '--total', '0'])).rejects.toThrow(/usage: error-taxonomy/);
    await expect(main(['--shards', '/tmp', '--total', 'ten'])).rejects.toThrow(/usage: error-taxonomy/);
  });

  it('prints criterion reachable when the ceiling clears the bar', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'error-taxonomy-'));
    const details = Array.from({ length: 2 }, (_, index) => ({
      qid: `q${String(index)}`,
      errorCode: 'NL2C_E_ENGINE_FAILED',
      error: "Invalid input 'x'",
    }));
    writeFileSync(join(directory, 'real-a.json'), JSON.stringify(reading('a', details)));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await main(['--shards', directory, '--total', '100']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('criterion reachable'));
    log.mockRestore();
  });
});
