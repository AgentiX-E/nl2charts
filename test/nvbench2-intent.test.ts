import { describe, expect, it } from 'vitest';
import {
  channelOf,
  columnTokens,
  compatible,
  cuesOf,
  groundingOf,
  mentionsOf,
  normalizeText,
  rankedFields,
  stem,
  tokensOf,
} from '../eval/nvbench2/core/intent.js';
import type { GroundingMap, SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['authorder', 'world_gross', 'fault_description', 'genre'],
  types: { authorder: 'quantitative', world_gross: 'quantitative', fault_description: 'category', genre: 'category' },
  examples: { genre: ['Comedy', 'Drama', 'A'], authorder: [1, 1.5, 3] },
  counts: { authorder: 3 },
};

describe('intent — text normalisation', () => {
  it('lowercases, strips punctuation and keeps unicode letters and digits', () => {
    expect(normalizeText('  Hello, WORLD!  ')).toBe('hello world');
    expect(normalizeText('auth_order-2')).toBe('auth order 2');
    expect(normalizeText('Gaudí Award (2020)')).toBe('gaudí award 2020');
    expect(normalizeText('___')).toBe('');
  });

  it('stems plurals without over-stemming short words or double-s', () => {
    expect(stem('authors')).toBe('author');
    expect(stem('categories')).toBe('category');
    expect(stem('class')).toBe('class');
    expect(stem('gas')).toBe('gas');
    expect(stem('order')).toBe('order');
  });

  it('tokenizes with stopwords removed, duplicates dropped and order kept', () => {
    expect(tokensOf('How many authors are there?')).toEqual(['many', 'author']);
    expect(tokensOf('author authors author')).toEqual(['author']);
    expect(tokensOf('   ')).toEqual([]);
  });

  it('splits camelCase, snake_case and acronym runs into column tokens', () => {
    expect(columnTokens('authorder')).toEqual(['authorder']);
    expect(columnTokens('world_gross')).toEqual(['world', 'gross']);
    expect(columnTokens('WorldGross')).toEqual(['world', 'gross']);
    expect(columnTokens('HTTPResponseCode')).toEqual(['http', 'response', 'code']);
    expect(columnTokens('a_b_a')).toEqual(['a', 'b']);
    expect(columnTokens('___')).toEqual([]);
  });
});

describe('intent — column mentions in four levels of evidence', () => {
  it('scores an exact phrase at 1.0 and breaks ties by column name', () => {
    const schema: SchemaView = { columns: ['beta', 'alpha'], types: { beta: 'category', alpha: 'category' } };
    expect(mentionsOf('plot alpha and beta', schema).slice(0, 2)).toEqual([
      { field: 'alpha', kind: 'exact-name', score: 1 },
      { field: 'beta', kind: 'exact-name', score: 1 },
    ]);
    expect(mentionsOf('the average world gross', SCHEMA)).toEqual([{ field: 'world_gross', kind: 'exact-name', score: 1 }]);
  });

  it('scores a value the question quotes at 0.9, for strings and numbers', () => {
    const mentions = mentionsOf('Comedy titles ranked for value 3', {
      ...SCHEMA,
      columns: ['genre', 'x'],
      types: { genre: 'category', x: 'quantitative' },
      examples: { genre: ['Comedy', 'Drama', 'A'], x: [3, 4, true, Number.NaN] },
    });
    expect(mentions).toContainEqual({ field: 'genre', kind: 'value', score: 0.9 });
    expect(mentions).toContainEqual({ field: 'x', kind: 'value', score: 0.9 });
  });

  it('scores all tokens present but out of order at 0.8', () => {
    const mentions = mentionsOf('description of each fault', SCHEMA);
    expect(mentions).toEqual([{ field: 'fault_description', kind: 'token', score: 0.8 }]);
  });

  it('scores a partial token overlap at 0.3 to 0.5 and a run-together name at 0.45', () => {
    const partial = mentionsOf('the fault description', {
      columns: ['fault_description_code'],
      types: { fault_description_code: 'category' },
    });
    expect(partial).toEqual([{ field: 'fault_description_code', kind: 'alias', score: 0.43 }]);
    const joined = mentionsOf('The average author order is displayed', {
      columns: ['authorder'],
      types: { authorder: 'quantitative' },
    });
    expect(joined).toEqual([{ field: 'authorder', kind: 'alias', score: 0.45 }]);
  });

  it('gives no mention to short, unmatched or empty-named columns', () => {
    expect(mentionsOf('id x', { columns: ['id_code'], types: { id_code: 'category' } })).toEqual([]);
    expect(mentionsOf('nothing here', { columns: ['zzz'], types: { zzz: 'category' } })).toEqual([]);
    expect(mentionsOf('anything', { columns: ['___'], types: {} })).toEqual([]);
    expect(mentionsOf('a value', {
      columns: ['flag'],
      types: { flag: 'category' },
      examples: { flag: [true, null] },
    })).toEqual([]);
  });

  it('reads examples only when they are arrays', () => {
    expect(mentionsOf('comedy', { columns: ['genre'], types: { genre: 'category' }, examples: { genre: 'Comedy' } })).toEqual([]);
  });
});

describe('intent — channel compatibility and ranked columns', () => {
  it('tables the channel type rule with unknown types accepted', () => {
    expect(compatible('x', undefined)).toBe(true);
    expect(compatible('x', 'category')).toBe(true);
    expect(compatible('y', 'category')).toBe(true);
    expect(compatible('theta', 'quantitative')).toBe(true);
    expect(compatible('theta', 'category')).toBe(false);
    expect(compatible('color', 'category')).toBe(true);
    expect(compatible('color', 'quantitative')).toBe(false);
    expect(compatible('size', 'quantitative')).toBe(true);
    expect(compatible('size', 'category')).toBe(false);
  });

  it('ranks grounded and compatible columns with schema order as tie-break', () => {
    const schema: SchemaView = {
      columns: ['b', 'a', 'n', 'q'],
      types: { b: 'category', a: 'category', n: 'quantitative', q: 'quantitative' },
    };
    const byField = new Map<string, { field: string; kind: 'token'; score: number }[]>([
      ['a', [{ field: 'a', kind: 'token', score: 1 }]],
      ['b', [{ field: 'b', kind: 'token', score: 1 }]],
      ['n', [{ field: 'n', kind: 'token', score: 0.5 }]],
      ['q', []],
    ]);
    const grounding: GroundingMap = { mentions: [], byField, cues: cuesOf('nothing') };
    expect(rankedFields(schema, grounding, 'color')).toEqual(['b', 'a']);
    expect(rankedFields(schema, grounding, 'theta')).toEqual(['n', 'q']);
    expect(rankedFields(schema, grounding, 'x')).toEqual(['b', 'a', 'n', 'q']);
    expect(rankedFields({ columns: ['z'], types: { z: 'category' } }, grounding, 'theta')).toEqual([]);
  });

  it('names a channel only when the word is one of the five', () => {
    expect(channelOf('theta')).toBe('theta');
    expect(channelOf('nope')).toBeUndefined();
  });
});

describe('intent — question cues', () => {
  it('reads all five aggregate cues and deduplicates them', () => {
    expect(cuesOf('average mean highest lowest total count sum').aggregates)
      .toEqual(['count', 'sum', 'mean', 'min', 'max']);
    expect(cuesOf('how many records').aggregates).toEqual(['count']);
    expect(cuesOf('the average mean').aggregates).toEqual(['mean']);
  });

  it('reads mark cues including explicit chart words', () => {
    const cues = cuesOf('compare the trend over time heatmap proportion distribution relationship');
    expect(cues.marks).toEqual(['bar', 'line', 'point', 'rect', 'arc', 'boxplot']);
    expect(cuesOf('a line chart').marks).toEqual(['line']);
    expect(cuesOf('a bar chart').marks).toEqual(['bar']);
    expect(cuesOf('a pie chart').marks).toEqual(['arc']);
    expect(cuesOf('a boxplot').marks).toEqual(['boxplot']);
    expect(cuesOf('a scatter').marks).toEqual(['point']);
    expect(cuesOf('by month').marks).toEqual(['line']);
  });

  it('reads bin, group-by and filter cues', () => {
    expect(cuesOf('monthly values by year').bin).toBe(true);
    expect(cuesOf('plain question').bin).toBe(false);
    expect(cuesOf('grouped by region').groupBy).toBe(true);
    expect(cuesOf('one per row').groupBy).toBe(true);
    expect(cuesOf('for each group').groupBy).toBe(true);
    expect(cuesOf('nothing here').groupBy).toBe(false);
  });

  it('reads numeric comparisons, deduplicates them and skips infinite literals', () => {
    expect(cuesOf('at least 2, at most 3.5, greater than 4, less than -5').filters).toEqual([
      { op: 'gte', value: 2 },
      { op: 'lte', value: 3.5 },
      { op: 'gt', value: 4 },
      { op: 'lt', value: -5 },
    ]);
    expect(cuesOf('2 or higher and 3 or lower').filters).toEqual([
      { op: 'gte', value: 2 },
      { op: 'lte', value: 3 },
    ]);
    expect(cuesOf('above 2 and above 2').filters).toEqual([{ op: 'gt', value: 2 }]);
    expect(cuesOf(`at least ${'9'.repeat(400)}`).filters).toEqual([]);
  });
});

describe('intent — grounding map', () => {
  it('indexes mentions by field and carries the cues', () => {
    const grounding = groundingOf('avg author order for Comedy by year', SCHEMA);
    expect(grounding.byField.get('authorder')?.[0]?.kind).toBe('alias');
    expect(grounding.byField.get('genre')?.[0]).toEqual({ field: 'genre', kind: 'value', score: 0.9 });
    expect(grounding.mentions.length).toBeGreaterThanOrEqual(2);
    expect(grounding.cues.bin).toBe(true);
    expect(grounding.cues.aggregates).toEqual(['mean']);
  });
});
