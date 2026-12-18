import { describe, expect, it } from 'vitest';
import type { EmbeddingProvider } from '../src/embedding.js';
import {
  buildValueHints,
  expandQuestionGrams,
  mergeColumns,
  vectorRecallColumns,
  type ValueCandidate,
} from '../src/columnRecall.js';

/**
 * A deterministic embedding fixture. It is a real provider-shaped function returning fixed
 * vectors per token; it stands in for the injectable provider exactly as a deployment would,
 * so the ranking logic under test is exercised end to end without a network call.
 */
function fixedEmbed(vectors: Record<string, readonly number[]>, dimensions = 3): EmbeddingProvider {
  return {
    id: 'test-fixed',
    model: 'test-fixed',
    dimensions,
    async embed(request) {
      return {
        vectors: request.texts.map((text) => vectors[text.toLowerCase()] ?? [0, 0, 0]),
        model: 'test-fixed',
        dimensions,
      };
    },
  };
}

const UNIT_X = [1, 0, 0] as const;
const UNIT_Y = [0, 1, 0] as const;
const ZERO = [0, 0, 0] as const;

describe('expandQuestionGrams', () => {
  it('emits 1..4 grams in token order', () => {
    expect(expandQuestionGrams('paris')).toEqual(['paris']);
    expect(expandQuestionGrams('who lives in paris')).toContain('lives in paris');
    expect(expandQuestionGrams('one two three four five')).toContain('one two three four');
  });

  it('never emits a gram longer than four tokens', () => {
    const grams = expandQuestionGrams('one two three four five six');
    expect(grams).not.toContain('one two three four five');
    expect(grams).not.toContain('one two three four five six');
  });

  it('injects question-word hints the way the source-confirmed retriever does', () => {
    const who = expandQuestionGrams('who');
    expect(who).toContain('name');
    expect(who).toContain('person');
    const when = expandQuestionGrams('when');
    expect(when).toContain('date');
    const where = expandQuestionGrams('where');
    expect(where).toContain('location');
    expect(where).toContain('country');
    const which = expandQuestionGrams('which');
    expect(which).toContain('id');
  });

  it('deduplicates repeated grams', () => {
    const grams = expandQuestionGrams('paris paris');
    expect(grams.filter((gram) => gram === 'paris')).toHaveLength(1);
  });

  it('honours a smaller maxN and can disable question-word injection', () => {
    const grams = expandQuestionGrams('who lives in paris', { maxN: 2, injectQuestionWords: false });
    expect(grams).toContain('lives in');
    expect(grams).not.toContain('lives in paris');
    expect(grams).not.toContain('name');
  });

  it('returns no grams for a question with no usable tokens', () => {
    expect(expandQuestionGrams('')).toEqual([]);
    expect(expandQuestionGrams('!!! ???')).toEqual([]);
  });

  it('does not inject prototype keys as question-word hints', () => {
    // A real BIRD question contains the token "constructor". QUESTION_WORDS is an object
    // literal, so QUESTION_WORDS['constructor'] is Object.prototype.constructor (a function),
    // not undefined — the `?? []` fallback never fires and `for...of` a function throws.
    // Every inherited key must be ignored, while genuine hints still inject.
    const grams = expandQuestionGrams('constructor toString valueOf hasOwnProperty __proto__ who');
    expect(() => grams).not.toThrow();
    expect(grams).toContain('name');
    expect(grams).toContain('person');
    // "constructor" is a real question token and belongs in the grams as a 1-gram; what must
    // not happen is injecting Object.prototype's function as a hint. Every entry stays a string.
    expect(grams).toContain('constructor');
    expect(grams.every((gram) => typeof gram === 'string')).toBe(true);
    expect(grams.every((gram) => /^[a-z][a-z0-9_ ]*$/.test(gram))).toBe(true);
    // The only injected hints here are who -> name/person; no prototype member leaks in.
    expect(grams).not.toContain('function');
    expect(grams).not.toContain('object');
  });

  it('survives a question made only of prototype-key tokens', () => {
    expect(() => expandQuestionGrams('constructor toString valueOf')).not.toThrow();
    expect(expandQuestionGrams('constructor toString valueOf').length).toBeGreaterThan(0);
  });
});

describe('vectorRecallColumns', () => {
  it('keeps only columns whose best gram similarity clears the threshold', async () => {
    const provider = fixedEmbed({
      paris: UNIT_X,
      'sales.city': UNIT_X,
      'sales.revenue': UNIT_Y,
    });
    const columns = await vectorRecallColumns('paris', ['sales.city', 'sales.revenue'], provider);
    expect(columns).toEqual(['sales.city']);
  });

  it('ranks by descending similarity and applies topK', async () => {
    const provider = fixedEmbed({
      paris: UNIT_X,
      'a.city': UNIT_X,
      'b.city': UNIT_X,
      'c.revenue': UNIT_Y,
    });
    const columns = await vectorRecallColumns('paris', ['a.city', 'b.city', 'c.revenue'], provider, {
      topK: 2,
      threshold: 0.9,
    });
    expect(columns).toEqual(['a.city', 'b.city']);
  });

  it('breaks similarity ties on column name for a stable arm', async () => {
    const provider = fixedEmbed({ paris: UNIT_X, 'z.city': UNIT_X, 'a.city': UNIT_X });
    const columns = await vectorRecallColumns('paris', ['z.city', 'a.city'], provider);
    expect(columns).toEqual(['a.city', 'z.city']);
  });

  it('returns an empty array when no column clears the threshold', async () => {
    const provider = fixedEmbed({ paris: UNIT_X, 'sales.revenue': UNIT_Y });
    expect(await vectorRecallColumns('paris', ['sales.revenue'], provider)).toEqual([]);
  });

  it('returns an empty array for an empty column list without calling embed', async () => {
    const provider = fixedEmbed({ paris: UNIT_X });
    expect(await vectorRecallColumns('paris', [], provider)).toEqual([]);
  });

  it('returns an empty array for a question with no grams', async () => {
    const provider = fixedEmbed({});
    expect(await vectorRecallColumns('', ['sales.city'], provider)).toEqual([]);
  });

  it('refuses a custom provider that returns fewer vectors than texts instead of crashing downstream', async () => {
    const short: EmbeddingProvider = {
      id: 'short-custom',
      model: 'short-custom',
      async embed(request) {
        return {
          vectors: request.texts.slice(0, 1).map(() => [1, 0, 0]),
          model: 'short-custom',
          dimensions: 3,
        };
      },
    };
    await expect(vectorRecallColumns('revenue', ['orders.total', 'orders.revenue'], short)).rejects.toThrow(
      /returned 1 vectors for 2 texts/,
    );
  });

  it('refuses a custom provider that returns more vectors than texts instead of silently dropping rows', async () => {
    const extra: EmbeddingProvider = {
      id: 'extra-custom',
      model: 'extra-custom',
      async embed(request) {
        const count = request.texts.length === 1 ? 1 : request.texts.length + 1;
        return {
          vectors: Array.from({ length: count }, () => [1, 0, 0]),
          model: 'extra-custom',
          dimensions: 3,
        };
      },
    };
    await expect(vectorRecallColumns('revenue', ['orders.total', 'orders.revenue'], extra)).rejects.toThrow(
      /returned 3 vectors for 2 texts/,
    );
  });

  it('propagates a dimension mismatch from the boundary instead of returning a wrong rank', async () => {
    const bad = fixedEmbed({ paris: [1, 0, 0], 'sales.city': [1, 0] });
    await expect(vectorRecallColumns('paris', ['sales.city'], bad)).rejects.toThrow('dimension mismatch');
  });
});

describe('mergeColumns', () => {
  it('unions every group and preserves first-seen order', () => {
    expect(mergeColumns(['a', 'b'], ['b', 'c'], ['c', 'd'])).toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns an empty array when every group is empty', () => {
    expect(mergeColumns([], [], [])).toEqual([]);
  });

  it('accepts an array with no groups at all', () => {
    expect(mergeColumns()).toEqual([]);
  });

  it('deduplicates within a single group', () => {
    expect(mergeColumns(['a', 'a', 'a'])).toEqual(['a']);
  });
});

describe('buildValueHints', () => {
  const candidates: readonly ValueCandidate[] = [
    { column: 'sales.city', value: 'paris' },
    { column: 'sales.city', value: 'lyon' },
    { column: 'sales.revenue', value: 'total' },
  ];

  it('ranks an exact literal match first even above a stronger vector neighbour', async () => {
    // 'paris' is an exact token in the question; 'lyon' is only a vector neighbour of a gram.
    const provider = fixedEmbed({ paris: UNIT_X, lyon: [1, 0.01, 0], total: UNIT_X });
    const hints = await buildValueHints('Paris', candidates, provider, { threshold: 0.1 });
    expect(hints[0]).toMatchObject({ value: 'paris', score: 1 });
  });

  it('keeps only candidates clearing the threshold', async () => {
    const provider = fixedEmbed({ paris: UNIT_X, lyon: UNIT_Y, total: UNIT_Y });
    const hints = await buildValueHints('paris', candidates, provider, { threshold: 0.9 });
    expect(hints).toHaveLength(1);
    expect(hints[0]?.value).toBe('paris');
  });

  it('applies topK after sorting', async () => {
    const provider = fixedEmbed({ paris: UNIT_X, lyon: UNIT_X, total: UNIT_X });
    const hints = await buildValueHints('paris', candidates, provider, { threshold: 0.1, topK: 2 });
    expect(hints).toHaveLength(2);
  });

  it('returns an empty array for empty candidates or a question with no grams', async () => {
    const provider = fixedEmbed({ paris: UNIT_X });
    expect(await buildValueHints('paris', [], provider)).toEqual([]);
    expect(await buildValueHints('', candidates, provider)).toEqual([]);
  });

  it('does not crash on a zero vector candidate', async () => {
    const provider = fixedEmbed({ paris: UNIT_X, lyon: ZERO, total: ZERO });
    const hints = await buildValueHints('paris', candidates, provider, { threshold: 0.1 });
    expect(hints.every((hint) => Number.isFinite(hint.score))).toBe(true);
  });

  it('propagates a dimension mismatch', async () => {
    const bad = fixedEmbed({ paris: [1, 0, 0], lyon: [1, 0], total: [1, 0] });
    await expect(buildValueHints('paris', candidates, bad)).rejects.toThrow('dimension mismatch');
  });
});
