import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { dataFromOption, normalizeOption, optionCarriesData, optionToSvg } from '../src/ssr.js';
import { COMPONENT_SPECS, clearData, createReactLibraryContract, numericPropNames, readData, registerData } from '../src/react.js';

describe('normalizeOption — one canonical form, so two snapshots compare structures', () => {
  it('sorts object keys at every depth', () => {
    expect(JSON.stringify(normalizeOption({ b: 1, a: { d: 2, c: 3 } }))).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('folds undefined to null, because both are the same absence once serialized', () => {
    expect(normalizeOption({ a: undefined })).toEqual({ a: null });
  });

  it('keeps array order, which is the data', () => {
    expect(normalizeOption([3, 1, 2])).toEqual([3, 1, 2]);
  });

  it('passes primitives and null through', () => {
    expect(normalizeOption('x')).toBe('x');
    expect(normalizeOption(7)).toBe(7);
    expect(normalizeOption(null)).toBe(null);
  });
});

describe('optionToSvg — the renderer is injected, its failure is named', () => {
  it('hands the renderer a canonical option and returns its svg', () => {
    const seen: string[] = [];
    const svg = optionToSvg({ b: 1, a: 2 }, (option) => {
      seen.push(JSON.stringify(option));
      return '<svg/>';
    });
    expect(svg).toBe('<svg/>');
    expect(seen[0]).toBe('{"a":2,"b":1}');
  });

  it('refuses an empty chart, which would look like a rendering bug', () => {
    expect.assertions(2);
    try {
      optionToSvg({}, () => '   ');
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
    }
  });

  it('turns a renderer exception into the same named code', () => {
    expect.assertions(2);
    try {
      optionToSvg({}, () => {
        throw new Error('canvas is not available');
      });
    } catch (error) {
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
      expect((error as { message: string }).message).toContain('canvas is not available');
    }
  });
});

describe('dataFromOption — the reverse read, in both shapes the compiler uses', () => {
  it('reads a dataset of records', () => {
    expect(dataFromOption({ dataset: { source: [{ year: '2019', population: 2154 }] } })).toEqual([['2019', 2154]]);
  });

  it('reads a dataset of tuples, and a dataset of bare values', () => {
    expect(dataFromOption({ dataset: { source: [['a', 1]] } })).toEqual([['a', 1]]);
    expect(dataFromOption({ dataset: { source: [1, 2] } })).toEqual([[1], [2]]);
  });

  it('falls back to per-series arrays when there is no dataset', () => {
    expect(dataFromOption({ series: [{ type: 'line', data: [1, 2, 3] }] })).toEqual([[1, 2, 3]]);
  });

  it('reads a single series object, which the compiler may emit instead of a list', () => {
    expect(dataFromOption({ series: { type: 'pie', data: [4] } })).toEqual([[4]]);
  });

  it('reports nothing for an option with no data and for a non-object', () => {
    expect(dataFromOption({ series: [{ type: 'line' }] })).toEqual([[]]);
    expect(dataFromOption('x')).toEqual([]);
    expect(dataFromOption({ dataset: { source: 'x' } })).toEqual([]);
  });

  it('says whether any value is carried', () => {
    expect(optionCarriesData({ dataset: { source: [['a', 1]] } })).toBe(true);
    expect(optionCarriesData({ series: [{ type: 'line' }] })).toBe(false);
  });
});

describe('the data registry — numbers arrive through a channel the model does not write', () => {
  it('hands back what was registered', () => {
    registerData('q1', [{ a: 1 }]);
    expect(readData('q1')).toEqual([{ a: 1 }]);
    clearData();
    expect(readData('q1')).toBeUndefined();
  });

  it('refuses an empty reference', () => {
    expect(() => registerData('', [])).toThrow('registerData needs a queryRef');
  });

  it('forgets everything on clear', () => {
    registerData('q1', [{ a: 1 }]);
    registerData('q2', [{ b: 2 }]);
    clearData();
    expect(readData('q2')).toBeUndefined();
  });
});

describe('createReactLibraryContract — injection, not import', () => {
  const injection = {
    defineComponent: (name: string, props: readonly string[]) => ({ name, props }),
    createLibrary: (components: readonly unknown[]) => ({
      components,
      prompt: () => components.map((component) => (component as { name: string }).name).join(', '),
    }),
  };

  it('defines one component per spec, in table order', () => {
    const contract = createReactLibraryContract(injection);
    expect(contract.components).toEqual(COMPONENT_SPECS.map((spec) => ({ name: spec.name, props: spec.props.map((prop) => prop.name) })));
  });

  it('quotes the signatures it built the components from', () => {
    const contract = createReactLibraryContract(injection);
    expect(contract.signatures[0]).toBe('Nl2Chart(queryRef: string, alt: string, title?: string)');
  });

  it('takes the prompt from the library when the library can speak', () => {
    expect(createReactLibraryContract(injection).prompt).toContain('Nl2Chart');
  });

  it('falls back to the static prompt when the library has no prompt method', () => {
    const contract = createReactLibraryContract({ ...injection, createLibrary: () => ({ components: [] }) });
    expect(contract.prompt).toContain('Exactly one statement is named `root`');
  });

  it('falls back when the library builder returns a non-object', () => {
    const contract = createReactLibraryContract({ ...injection, createLibrary: () => null });
    expect(contract.prompt.length).toBeGreaterThan(0);
  });

  it('accepts a spec list of its own, so a host can ship a subset', () => {
    const subset = [COMPONENT_SPECS[0] as (typeof COMPONENT_SPECS)[number]];
    const contract = createReactLibraryContract({ ...injection, specs: subset });
    expect(contract.components).toHaveLength(1);
    expect(contract.signatures).toHaveLength(1);
  });

  it('reports the numeric props of a layout component and none for a chart', () => {
    const card = COMPONENT_SPECS.find((spec) => spec.name === 'Card') as (typeof COMPONENT_SPECS)[number];
    const chart = COMPONENT_SPECS.find((spec) => spec.name === 'Nl2Chart') as (typeof COMPONENT_SPECS)[number];
    expect(numericPropNames(card)).toEqual(['gap', 'columns']);
    expect(numericPropNames(chart)).toEqual([]);
  });
});
