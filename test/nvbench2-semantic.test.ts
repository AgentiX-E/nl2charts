import { describe, expect, it } from 'vitest';
import {
  augmentGrounding,
  cosineOf,
  SEMANTIC_CEIL,
  SEMANTIC_FLOOR,
  SEMANTIC_TOP,
  semanticMentions,
  semanticScoreOf,
} from '../eval/nvbench2/core/semantic.js';
import type { GroundingMap, Mention } from '../eval/nvbench2/core/types.js';

const CUES = { aggregates: [], marks: [], bin: false, groupBy: false, filters: [] } as const;

function mapOf(mentions: readonly Mention[]): GroundingMap {
  const byField = new Map<string, readonly Mention[]>();
  for (const mention of mentions) byField.set(mention.field, [mention]);
  return { mentions, byField, cues: CUES };
}

describe('cosineOf', () => {
  it('measures the angle between two vectors', () => {
    expect(cosineOf([1, 0], [1, 0])).toBeCloseTo(1, 12);
    expect(cosineOf([1, 0], [0, 1])).toBeCloseTo(0, 12);
    expect(cosineOf([1, 1], [1, 2])).toBeCloseTo(3 / (Math.sqrt(2) * Math.sqrt(5)), 12);
  });

  it('scores a zero vector on either side as zero', () => {
    expect(cosineOf([0, 0], [1, 2])).toBe(0);
    expect(cosineOf([1, 2], [0, 0])).toBe(0);
  });

  it('refuses vectors of different dimension', () => {
    expect(() => cosineOf([1, 0], [1, 0, 0])).toThrow('semantic: dimension mismatch 2 vs 3');
  });
});

describe('semanticScoreOf', () => {
  it('scores a cosine at or below the floor as nothing', () => {
    expect(semanticScoreOf(SEMANTIC_FLOOR)).toBe(0);
    expect(semanticScoreOf(0.05)).toBe(0);
    expect(semanticScoreOf(-0.5)).toBe(0);
  });

  it('maps the open interval above the floor onto (0, ceil]', () => {
    expect(semanticScoreOf(0.5)).toBe(0.24);
    expect(semanticScoreOf(1)).toBe(SEMANTIC_CEIL);
    // A cosine above 1 is impossible for unit vectors but clamp anyway: the cap is the contract.
    expect(semanticScoreOf(1.2)).toBe(SEMANTIC_CEIL);
  });
});

describe('semanticMentions', () => {
  it('ranks fields by similarity and keeps the top four', () => {
    const vectors = new Map<string, readonly number[]>([
      ['a', [1, 0]],
      ['b', [0.9, 0.44]],
      ['c', [0.7, 0.7]],
      ['d', [0.5, 0.87]],
      ['e', [0.2, 0.98]],
      ['f', [1, 0.01]],
    ]);
    const mentions = semanticMentions([1, 0], ['a', 'b', 'c', 'd', 'e', 'f'], vectors);
    expect(mentions).toHaveLength(SEMANTIC_TOP);
    expect(mentions.map((entry) => entry.field)).toEqual(['a', 'f', 'b', 'c']);
    expect(mentions.every((entry) => entry.kind === 'semantic')).toBe(true);
    expect(mentions[0]?.score).toBe(SEMANTIC_CEIL);
  });

  it('breaks a score tie by field name', () => {
    const vectors = new Map<string, readonly number[]>([
      ['zebra', [1, 0]],
      ['alpha', [1, 0]],
    ]);
    const mentions = semanticMentions([1, 0], ['zebra', 'alpha'], vectors);
    expect(mentions.map((entry) => entry.field)).toEqual(['alpha', 'zebra']);
  });

  it('skips a field with no vector and a field below the floor', () => {
    const vectors = new Map<string, readonly number[]>([
      ['kept', [1, 0]],
      ['orthogonal', [0, 1]],
    ]);
    const mentions = semanticMentions([1, 0], ['kept', 'missing', 'orthogonal'], vectors);
    expect(mentions.map((entry) => entry.field)).toEqual(['kept']);
  });

  it('returns nothing when no column has a vector', () => {
    expect(semanticMentions([1, 0], ['a', 'b'], new Map())).toEqual([]);
  });
});

describe('augmentGrounding', () => {
  it('keeps the lexical mention when the semantic one is lower or equal', () => {
    const base = mapOf([{ field: 'region', kind: 'exact-name', score: 1 }]);
    const merged = augmentGrounding(base, [{ field: 'region', kind: 'semantic', score: 0.85 }]);
    expect(merged.mentions).toEqual([{ field: 'region', kind: 'exact-name', score: 1 }]);
    expect(merged.byField.get('region')).toEqual([{ field: 'region', kind: 'exact-name', score: 1 }]);
    expect(merged.cues).toBe(CUES);
  });

  it('replaces a lexical mention only with a strictly higher score', () => {
    const base = mapOf([{ field: 'region', kind: 'alias', score: 0.45 }]);
    const merged = augmentGrounding(base, [{ field: 'region', kind: 'semantic', score: 0.85 }]);
    expect(merged.mentions).toEqual([{ field: 'region', kind: 'semantic', score: 0.85 }]);
    // The same score is a tie the lexical mention wins.
    const tied = augmentGrounding(base, [{ field: 'region', kind: 'semantic', score: 0.45 }]);
    expect(tied.mentions).toEqual([{ field: 'region', kind: 'alias', score: 0.45 }]);
  });

  it('adds semantic mentions for fields the lexical tier never mentioned, sorted', () => {
    const base = mapOf([{ field: 'region', kind: 'token', score: 0.8 }]);
    const merged = augmentGrounding(base, [
      { field: 'sales', kind: 'semantic', score: 0.7 },
      { field: 'profit', kind: 'semantic', score: 0.85 },
    ]);
    expect(merged.mentions.map((entry) => entry.field)).toEqual(['profit', 'region', 'sales']);
    expect(merged.byField.get('profit')).toEqual([{ field: 'profit', kind: 'semantic', score: 0.85 }]);
    expect(merged.byField.get('region')).toEqual([{ field: 'region', kind: 'token', score: 0.8 }]);
  });

  it('handles an empty lexical map', () => {
    const merged = augmentGrounding(mapOf([]), [{ field: 'sales', kind: 'semantic', score: 0.6 }]);
    expect(merged.mentions).toEqual([{ field: 'sales', kind: 'semantic', score: 0.6 }]);
    expect(merged.byField.size).toBe(1);
  });
});
