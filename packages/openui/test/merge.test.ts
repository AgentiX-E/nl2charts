import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { mergeStatements, parseStatements, patchShare, pruneUnreachable, serialize } from '../src/merge.js';

const BASE = ['$days = 30', 'root = Card([chart, table])', 'chart = Nl2Chart("q1", "Population")', 'table = Nl2Table("q2", "Rows")'].join('\n');

describe('parseStatements — one statement per line, or a refusal', () => {
  it('reads names and sources in order', () => {
    expect(parseStatements(BASE)).toEqual([
      { name: '$days', source: '30' },
      { name: 'root', source: 'Card([chart, table])' },
      { name: 'chart', source: 'Nl2Chart("q1", "Population")' },
      { name: 'table', source: 'Nl2Table("q2", "Rows")' },
    ]);
  });

  it('skips blank lines and comments', () => {
    expect(parseStatements('\n# a note\nroot = Card([])\n\n')).toEqual([{ name: 'root', source: 'Card([])' }]);
  });

  it('refuses a line it cannot read, naming the line', () => {
    expect.assertions(3);
    try {
      parseStatements('root = Card([])\nthis is not a statement');
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_INPUT');
      expect((error as { message: string }).message).toContain('line 2');
    }
  });
});

describe('serialize — the inverse of parse', () => {
  it('round-trips a program', () => {
    expect(serialize(parseStatements(BASE))).toBe(BASE);
  });
});

describe('mergeStatements — name-level patching', () => {
  it('replaces a statement in place, keeping its position', () => {
    const merged = mergeStatements(BASE, 'chart = Nl2Chart("q3", "Population, 2024")');
    expect(parseStatements(merged).map((statement) => statement.name)).toEqual(['$days', 'root', 'chart', 'table']);
    expect(merged).toContain('Nl2Chart("q3"');
    expect(merged).not.toContain('Nl2Chart("q1"');
  });

  it('appends a name it has not seen', () => {
    const merged = mergeStatements(BASE, 'note = Narrative("Top three by population")');
    expect(parseStatements(merged).at(-1)).toEqual({ name: 'note', source: 'Narrative("Top three by population")' });
  });

  it('deletes a statement assigned null', () => {
    const merged = mergeStatements(BASE, 'table = null');
    expect(parseStatements(merged).map((statement) => statement.name)).toEqual(['$days', 'root', 'chart']);
  });

  it('keeps a variable a patch tries to delete', () => {
    const merged = mergeStatements(BASE, '$days = null');
    expect(parseStatements(merged).map((statement) => statement.name)).toContain('$days');
  });

  it('accepts a null assignment for a name it does not have', () => {
    expect(mergeStatements(BASE, 'ghost = null')).toBe(BASE);
  });

  it('is idempotent: the same patch twice is the same program', () => {
    const once = mergeStatements(BASE, 'chart = Nl2Chart("q3", "Population, 2024")\nnote = Narrative("x")');
    const twice = mergeStatements(once, 'chart = Nl2Chart("q3", "Population, 2024")\nnote = Narrative("x")');
    expect(twice).toBe(once);
  });

  it('converges from any order of patch lines', () => {
    const patches = ['chart = Nl2Chart("q3", "b")', 'table = null', 'note = Narrative("n")', 'root = Card([chart, note])'];
    const forwards = patches.reduce((program, patch) => mergeStatements(program, patch), BASE);
    const backwards = [...patches].reverse().reduce((program, patch) => mergeStatements(program, patch), BASE);
    // Deletion and creation commute here because no patch touches a name another one creates.
    expect(parseStatements(backwards).map((statement) => statement.name).sort()).toEqual(
      parseStatements(forwards).map((statement) => statement.name).sort(),
    );
  });
});

describe('pruneUnreachable — what root can no longer reach', () => {
  it('drops an orphan left by a replacement', () => {
    const merged = mergeStatements(BASE, 'root = Card([chart])');
    expect(parseStatements(pruneUnreachable(merged)).map((statement) => statement.name)).toEqual(['$days', 'root', 'chart']);
  });

  it('keeps every variable, reachable or not', () => {
    expect(parseStatements(pruneUnreachable(BASE)).map((statement) => statement.name)).toContain('$days');
  });

  it('keeps a program with no root whole, because there is nothing to walk from', () => {
    const orphan = 'chart = Nl2Chart("q1", "Population")';
    expect(pruneUnreachable(orphan)).toBe(orphan);
  });

  it('keeps a name referenced only by a dropped statement? no — it is unreachable', () => {
    const program = ['root = Card([])', 'lost = Card([deep])', 'deep = Narrative("x")'].join('\n');
    expect(parseStatements(pruneUnreachable(program)).map((statement) => statement.name)).toEqual(['root']);
  });

  it('survives a statement whose source names nothing', () => {
    const program = ['root = 1 + 2'].join('\n');
    expect(pruneUnreachable(program)).toBe(program);
  });

  it('visits a diamond once, not once per path', () => {
    const program = ['root = Card([a, b])', 'a = Card([shared])', 'b = Card([shared])', 'shared = Narrative("x")'].join('\n');
    expect(parseStatements(pruneUnreachable(program)).map((statement) => statement.name)).toEqual(['root', 'a', 'b', 'shared']);
  });

  it('follows a reference two levels deep', () => {
    const program = ['root = Card([outer])', 'outer = Card([inner])', 'inner = Narrative("x")', 'gone = Narrative("y")'].join('\n');
    expect(parseStatements(pruneUnreachable(program)).map((statement) => statement.name)).toEqual(['root', 'outer', 'inner']);
  });
});

describe('patchShare — what an edit costs', () => {
  it('reports the patch as a fraction of the program', () => {
    const share = patchShare(BASE, 'chart = Nl2Chart("q3", "Population, 2024")');
    expect(share).toBeGreaterThan(0);
    expect(share).toBeLessThan(0.5);
  });

  it('is zero for an empty patch', () => {
    expect(patchShare(BASE, '')).toBe(0);
  });

  it('is zero for an empty base rather than infinite', () => {
    expect(patchShare('', 'root = Card([])')).toBe(0);
  });
});
