import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { COMPONENT_SPECS } from '../src/specs.js';
import { DATA_COMPONENTS, assertNoDataLiterals, dataLiteralsIn, isDataComponent } from '../src/numeric-guard.js';

// Real acorn, real programs. The gate exists because a regex cannot tell `pop(2154)` from
// `pop("2154 people")`, so its tests are the two sides of that difference.

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(isNl2ChartsError(error)).toBe(true);
    return (error as { code: string }).code;
  }
  throw new Error('expected a refusal');
}

describe('dataLiteralsIn — a number inside a data component', () => {
  it('finds a positional literal', () => {
    const findings = dataLiteralsIn('root = Nl2Chart("q1", "Population", 2154)');
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'numeric-literal', component: 'Nl2Chart', text: '2154' });
    expect(findings[0]?.line).toBe(1);
  });

  it('finds a negative literal as one value, not as an operator and a value', () => {
    expect(dataLiteralsIn('root = BarChart("q1", -5)')[0]).toMatchObject({ text: '-5' });
  });

  it('finds a literal nested in an object argument', () => {
    const findings = dataLiteralsIn('root = PieChart("q1", { radius: 40 })');
    expect(findings).toHaveLength(1);
    expect(findings[0]?.text).toBe('40');
  });

  it('names the innermost data component once, even when components nest', () => {
    const findings = dataLiteralsIn('root = Card([Nl2Chart("q1", 1)])');
    expect(findings).toHaveLength(1);
    expect(findings[0]?.component).toBe('Nl2Chart');
  });

  it('reports one finding per literal, ordered by position', () => {
    const findings = dataLiteralsIn('root = Nl2Chart("q1", 3, "x", 1)');
    expect(findings.map((finding) => finding.text)).toEqual(['3', '1']);
    expect(findings.map((finding) => finding.column)).toEqual([...findings.map((finding) => finding.column)].sort((a, b) => a - b));
  });

  it('finds a bare array of numbers outside any component', () => {
    const findings = dataLiteralsIn('data = [2, 1, 5, 4]');
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'numeric-array', component: 'array', text: '[2, 1, 5, 4]' });
  });

  it('finds a literal array with a negative element', () => {
    expect(dataLiteralsIn('data = [-2, 3]')[0]).toMatchObject({ kind: 'numeric-array' });
  });
});

describe('dataLiteralsIn — what must not fire', () => {
  it('ignores a number written as text', () => {
    expect(dataLiteralsIn('root = Narrative("In 2024 there were 2154 people")')).toEqual([]);
  });

  it('ignores a number in a field name', () => {
    expect(dataLiteralsIn('root = Nl2Table("q2", r["pop2024"])')).toEqual([]);
  });

  it('ignores an empty array', () => {
    expect(dataLiteralsIn('root = Card([])')).toEqual([]);
  });

  it('ignores an array that mixes numbers with a string', () => {
    expect(dataLiteralsIn('labels = [1, "two", 3]')).toEqual([]);
  });

  it('ignores numbers passed to a layout component', () => {
    expect(dataLiteralsIn('root = Card("title", 8, 3)')).toEqual([]);
  });

  it('ignores a call that names no component', () => {
    expect(dataLiteralsIn('root = compute(2154)')).toEqual([]);
  });

  it('still fires one dot out, on a member call', () => {
    expect(dataLiteralsIn('root = lib.Nl2Chart("q1", 2154)')).toHaveLength(1);
  });

  it('ignores a member call to something that is not a component', () => {
    expect(dataLiteralsIn('root = lib.compute(2154)')).toEqual([]);
  });

  it('ignores a computed member call, which no static gate can resolve', () => {
    expect(dataLiteralsIn('root = lib["Nl2Chart"]("q1", 2154)')).toEqual([]);
  });

  it('ignores a call whose callee is not a name at all', () => {
    expect(dataLiteralsIn('root = (function () { return 1 })()')).toEqual([]);
  });

  it('walks a template literal without mistaking its parts for nodes', () => {
    expect(dataLiteralsIn('root = Nl2Chart(`q1`, "alt")')).toEqual([]);
  });

  it('counts one violation once when one data component sits inside another', () => {
    expect(dataLiteralsIn('root = Nl2Chart(Series("q1", 5))')).toHaveLength(1);
  });

  it('refuses a program acorn cannot parse', () => {
    expect(codeOf(() => dataLiteralsIn('root = Nl2Chart('))).toBe('NL2C_E_INVALID_INPUT');
  });
});

describe('assertNoDataLiterals — the gate as a throw', () => {
  it('passes a program that only names data', () => {
    expect(() => assertNoDataLiterals('root = Nl2Chart("q1", "Population by city")')).not.toThrow();
  });

  it('refuses with the finding attached, so a caller can say where', () => {
    expect.assertions(5);
    try {
      assertNoDataLiterals('root = Card([Nl2Chart("q1", "pop"), MetricCard("q2", "Total", 42)])');
    } catch (error) {
      const failure = error as { code: string; message: string; details: { findings: readonly unknown[] } };
      expect(failure.code).toBe('NL2C_E_GUARD_REJECTED');
      expect(failure.message).toContain('line 1');
      expect(failure.message).toContain('MetricCard');
      expect(failure.details.findings).toHaveLength(1);
      expect(isNl2ChartsError(error)).toBe(true);
    }
  });

  it('covers every component a host may register as data-bearing', () => {
    for (const component of DATA_COMPONENTS) {
      expect(dataLiteralsIn(`root = ${component}(1)`)).toHaveLength(1);
    }
  });
});

describe('the guard and the specs cannot drift apart', () => {
  it('guards every spec marked data-bearing and leaves layout components alone', () => {
    for (const spec of COMPONENT_SPECS) {
      expect(isDataComponent(spec.name), spec.name).toBe(spec.data);
    }
  });

  it('keeps only the five legacy chart names outside COMPONENT_SPECS', () => {
    const specNames = new Set(COMPONENT_SPECS.map((spec) => spec.name));
    const legacy = DATA_COMPONENTS.filter((name) => !specNames.has(name)).sort();
    expect(legacy).toEqual(['AreaChart', 'BarChart', 'LineChart', 'PieChart', 'Series']);
  });

  it('treats an unknown component name as layout', () => {
    expect(isDataComponent('Unknown')).toBe(false);
  });
});
