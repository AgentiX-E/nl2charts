import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGGREGATES,
  CANDIDATE_SOURCES,
  CHANNELS,
  CHART_MARKS,
  DEFAULT_WEIGHTS,
  POOL_MAX,
  SELECT_K,
  VERIFY_CODES,
} from '../eval/nvbench2/core/types.js';
import {
  aggregateOfSpec,
  atomsOf,
  canonicalJson,
  draftOf,
  encodingOf,
  fieldOfSpec,
  isRecordLike,
  signatureOf,
  similarityOf,
  specOf,
} from '../eval/nvbench2/core/signature.js';

describe('core types — the shared vocabulary is pinned', () => {
  it('pins the corpus vocabulary and the pool constants', () => {
    expect(CHART_MARKS).toEqual(['bar', 'line', 'point', 'rect', 'arc', 'boxplot']);
    expect(CHANNELS).toEqual(['x', 'y', 'theta', 'color', 'size']);
    expect(AGGREGATES).toEqual(['count', 'sum', 'mean', 'min', 'max']);
    expect(POOL_MAX).toBe(64);
    expect(SELECT_K).toBe(3);
    expect(CANDIDATE_SOURCES).toEqual(['model', 'add-channel', 'replace', 'swap', 'mirror', 'aggregate', 'transform', 'filter', 'coerce', 'axis', 'shape']);
    expect(VERIFY_CODES).toHaveLength(9);
    expect(DEFAULT_WEIGHTS.bias).toBeLessThan(0);
    expect(DEFAULT_WEIGHTS.grounding).toBeGreaterThan(0);
  });

  it('keeps the core free of gold, judge and arm imports', () => {
    const dir = join(process.cwd(), 'eval/nvbench2/core');
    const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const name of files) {
      const text = readFileSync(join(dir, name), 'utf8');
      expect(text).not.toMatch(/from\s+['"][^'"]*judge/);
      expect(text).not.toMatch(/from\s+['"][^'"]*arm/);
      expect(text).not.toMatch(/from\s+['"][^'"]*check/);
      expect(text).not.toMatch(/from\s+['"][^'"]*fetch/);
    }
  });
});

describe('signature — canonical identity of a draft', () => {
  it('recognises records and refuses arrays, null and primitives', () => {
    expect(isRecordLike({ a: 1 })).toBe(true);
    expect(isRecordLike([1])).toBe(false);
    expect(isRecordLike(null)).toBe(false);
    expect(isRecordLike('x')).toBe(false);
  });

  it('reads encoding maps and channel specs only when they are records', () => {
    expect(encodingOf({ encoding: { x: { field: 'a' } } })).toEqual({ x: { field: 'a' } });
    expect(encodingOf({ encoding: 'x' })).toBeUndefined();
    expect(encodingOf({})).toBeUndefined();
    expect(specOf({ encoding: { x: { field: 'a' } } }, 'x')).toEqual({ field: 'a' });
    expect(specOf({ encoding: { x: 'a' } }, 'x')).toBeUndefined();
    expect(specOf({ encoding: { x: { field: 'a' } } }, 'y')).toBeUndefined();
    expect(specOf({}, 'x')).toBeUndefined();
  });

  it('extracts a field from a string, an object, a list field, and refuses the rest', () => {
    expect(fieldOfSpec('a')).toBe('a');
    expect(fieldOfSpec({ field: 'b' })).toBe('b');
    expect(fieldOfSpec({ field: ['c', 'd'] })).toBe('c');
    expect(fieldOfSpec({ field: [1] })).toBeUndefined();
    expect(fieldOfSpec({ field: 3 })).toBeUndefined();
    expect(fieldOfSpec({})).toBeUndefined();
    expect(fieldOfSpec(7)).toBeUndefined();
    expect(fieldOfSpec(undefined)).toBeUndefined();
  });

  it('extracts an aggregate only when it is a string', () => {
    expect(aggregateOfSpec({ aggregate: 'count' })).toBe('count');
    expect(aggregateOfSpec({ aggregate: 2 })).toBeUndefined();
    expect(aggregateOfSpec({})).toBeUndefined();
    expect(aggregateOfSpec('count')).toBeUndefined();
  });

  it('writes deterministic JSON with sorted keys and null for undefined', () => {
    expect(canonicalJson({ b: 1, a: [2, undefined] })).toBe('{"a":[2,null],"b":1}');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson('x')).toBe('"x"');
    expect(canonicalJson(null)).toBe('null');
  });

  it('reduces a reply entry to mark, encoding and transform, dropping everything else', () => {
    const draft = draftOf({
      mark: 'bar',
      encoding: { x: { field: 'a' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'a', gte: 2 } }],
      title: 'dropped',
      width: 400,
      unknownChannel: { field: 'z' },
    });
    expect(draft).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'a' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'a', gte: 2 } }],
    });
    expect(draftOf({ mark: 'bar', encoding: { x: 'a' }, transform: [] })).toEqual({ mark: 'bar', encoding: { x: 'a' } });
  });

  it('refuses entries that are not charts', () => {
    expect(draftOf(null)).toBeUndefined();
    expect(draftOf({ mark: 'pie', encoding: { x: 'a' } })).toBeUndefined();
    expect(draftOf({ mark: 'bar' })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: [1] })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: {} })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: { x: { field: 3 } } })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: { x: { aggregate: 3 } } })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: { x: {} } })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: { x: 5 } })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: { x: '' } })).toBeUndefined();
    expect(draftOf({ mark: 'bar', encoding: { x: { field: 'a' }, y: { aggregate: 'count' }, color: { field: 'b' } } })).toBeDefined();
  });

  it('signs channels in fixed order and ignores keys the judge does not compare', () => {
    const a = { mark: 'BAR', encoding: { y: { field: 'a', title: 'ignored' }, x: 'b' } };
    const b = { mark: 'bar', encoding: { x: 'b', y: { field: 'a' } } };
    expect(signatureOf(a)).toBe(signatureOf(b));
    expect(signatureOf(a)).toContain('bar|x:"b";y:');
    expect(signatureOf({ mark: 'bar' })).toBe('bar||[]');
    expect(signatureOf({ mark: 'bar', encoding: { x: 5 } })).toBe('bar|x:null|[]');
    expect(signatureOf({ encoding: { x: 'a' } })).toBe('');
  });

  it('treats an empty or absent transform as the same chart', () => {
    expect(signatureOf({ mark: 'bar', encoding: { x: 'a' }, transform: [] }))
      .toBe(signatureOf({ mark: 'bar', encoding: { x: 'a' } }));
    expect(signatureOf({ mark: 'bar', encoding: { x: 'a' }, transform: [{ filter: { field: 'a', gte: 2 } }] }))
      .not.toBe(signatureOf({ mark: 'bar', encoding: { x: 'a' } }));
  });

  it('builds atoms from mark, string channels, object channels, bins, filters and other transforms', () => {
    const chart = {
      mark: 'Bar',
      encoding: {
        x: 'a',
        y: { field: 'b', aggregate: 'sum' },
        color: { field: ['c'] },
        theta: { aggregate: 'count' },
        size: { bin: { maxbins: 10 } },
      },
      transform: [
        { filter: { field: 'b', gte: 2, lte: 5 } },
        { filter: { field: 3, equal: 1 } },
        { calculate: 'x', as: 'y' },
        'skip',
      ],
    };
    const atoms = atomsOf(chart);
    expect(atoms).toContain('mark:bar');
    expect(atoms).toContain('x:a');
    expect(atoms).toContain('y:b:sum:');
    expect(atoms).toContain('color:c::');
    expect(atoms).toContain('theta::count:');
    expect(atoms).toContain('size:::{"maxbins":10}');
    expect(atoms).toContain('filter:b:gte=2');
    expect(atoms).toContain('filter:b:lte=5');
    expect(atoms).toContain('filter::equal=1');
    expect(atoms).toContain('transform:as="y"');
    expect(atoms).toContain('transform:calculate="x"');
    expect(atomsOf({ mark: 'bar', encoding: { x: 5 } })).toEqual(['mark:bar']);
    expect(atomsOf({ mark: 'bar' })).toEqual(['mark:bar']);
  });

  it('scores similarity as Jaccard over atoms, with zero for an empty draft', () => {
    const base = { mark: 'bar', encoding: { x: { field: 'a' }, y: { aggregate: 'count' } } };
    const same = { mark: 'bar', encoding: { y: { aggregate: 'count' }, x: { field: 'a' } } };
    const other = { mark: 'line', encoding: { x: { field: 'a' }, y: { field: 'b' } } };
    expect(similarityOf(base, same)).toBe(1);
    expect(similarityOf(base, other)).toBeGreaterThan(0);
    expect(similarityOf(base, other)).toBeLessThan(1);
    expect(similarityOf(base, { mark: 'arc', encoding: { theta: { field: 'z' } } })).toBeGreaterThanOrEqual(0);
    expect(similarityOf({}, base)).toBe(0);
    expect(similarityOf(base, {})).toBe(0);
  });
});
