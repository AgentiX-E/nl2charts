import { describe, expect, it } from 'vitest';
import type { EmbeddingProvider } from '../packages/ai/src/embedding.js';
import {
  columnDescription,
  fieldRecall,
  idToDescription,
  isEntryPoint,
  lexicalArm,
  main,
  runZeroLlmHarness,
  unionArm,
  vectorArm,
} from '../eval/zero-llm-recall.js';
import { CASES, SCHEMA } from '../eval/linking-ablation.js';

/** Deterministic bag-of-words provider fixture, shared across the arm tests. */
const hash: EmbeddingProvider = {
  id: 'fixture',
  model: 'fixture',
  dimensions: 256,
  async embed(request) {
    const vectors = request.texts.map((text) => {
      const vector = new Array<number>(256).fill(0);
      for (const token of text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1)) {
        let h = 0x811c9dc5;
        for (const ch of token) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
        vector[h % 256] = (vector[h % 256] as number) + 1;
      }
      const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
      return norm === 0 ? vector : vector.map((value) => value / norm);
    });
    return { vectors, model: 'fixture', dimensions: 256 };
  },
};

const IDS = SCHEMA.flatMap((table) => table.columns.map((column) => `${table.table}.${column.name}`));

describe('columnDescription', () => {
  it('includes the column id so descriptions stay unique', () => {
    const text = columnDescription(SCHEMA[0]!, SCHEMA[0]!.columns[0]!);
    expect(text).toContain('orders.order_id');
  });

  it('folds aliases and samples into the indexed text', () => {
    const region = SCHEMA[0]!.columns.find((column) => column.name === 'region')!;
    const text = columnDescription(SCHEMA[0]!, region);
    expect(text).toContain('territory');
    expect(text).toContain('north');
  });
});

describe('idToDescription', () => {
  it('maps every schema column to one description', () => {
    const map = idToDescription(SCHEMA);
    expect(map.size).toBe(IDS.length);
    expect(map.get('orders.amount')).toContain('revenue');
  });
});

describe('fieldRecall', () => {
  it('is the share of expected columns the arm recalled', () => {
    expect(fieldRecall(['a', 'b'], ['a'])).toBe(0.5);
    expect(fieldRecall(['a'], ['a', 'b'])).toBe(1);
  });

  it('is zero when the arm returns nothing and one for empty expectations', () => {
    expect(fieldRecall(['a'], [])).toBe(0);
    expect(fieldRecall([], ['a'])).toBe(1);
  });
});

describe('lexicalArm', () => {
  it('returns top-3 lexical columns as table.column ids', () => {
    const result = lexicalArm('revenue by region');
    expect(result.length).toBeLessThanOrEqual(3);
    expect(result.every((id) => IDS.includes(id))).toBe(true);
  });
});

describe('vectorArm', () => {
  it('returns cosine-recalled columns as table.column ids', async () => {
    const result = await vectorArm('revenue by region', hash);
    expect(result.length).toBeLessThanOrEqual(3);
    expect(result.every((id) => IDS.includes(id))).toBe(true);
  });

  it('returns nothing for a question with no usable words', async () => {
    expect(await vectorArm('', hash)).toEqual([]);
  });
});

describe('unionArm', () => {
  it('unions both arms without duplicates', () => {
    expect(unionArm(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
  });
});

describe('runZeroLlmHarness', () => {
  it('produces three arms with recall in [0,1] and a non-negative union gain', async () => {
    const logs: string[] = [];
    const report = await runZeroLlmHarness({ provider: hash, log: (line) => logs.push(line) });
    expect(report.arms.map((arm) => arm.arm)).toEqual(['lexical', 'vector', 'union']);
    for (const arm of report.arms) {
      expect(arm.meanRecall).toBeGreaterThanOrEqual(0);
      expect(arm.meanRecall).toBeLessThanOrEqual(1);
    }
    expect(report.unionGainPp).toBeGreaterThanOrEqual(0);
    expect(report.note).toContain('HARNESS PROOF');
    expect(logs.length).toBeGreaterThan(0);
  });

  it('honours a question limit for a quick smoke run', async () => {
    const report = await runZeroLlmHarness({ provider: hash, limit: 2 });
    expect(report.questions).toBe(2);
  });

  it('rejects a non-positive or non-finite limit', async () => {
    await expect(runZeroLlmHarness({ provider: hash, limit: 0 })).rejects.toThrow('limit');
    await expect(runZeroLlmHarness({ provider: hash, limit: Number.NaN })).rejects.toThrow('limit');
  });

  it('exposes the case count and topK in the report', async () => {
    const report = await runZeroLlmHarness({ provider: hash, limit: 1 });
    expect(report.totalCases).toBe(CASES.length);
    expect(report.topK).toBe(3);
  });

  it('uses the built-in hash provider when none is injected', async () => {
    const report = await runZeroLlmHarness({ limit: 2 });
    expect(report.questions).toBe(2);
    expect(report.arms).toHaveLength(3);
  });
});

describe('main', () => {
  it('runs the harness and logs to stdout', async () => {
    const original = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => { lines.push(args[0] as string); };
    try {
      await main();
    } finally {
      console.log = original;
    }
    expect(lines.some((line) => line.includes('HARNESS PROOF'))).toBe(true);
  });
});

describe('isEntryPoint', () => {
  it('is false for an undefined argv', () => {
    expect(isEntryPoint(undefined)).toBe(false);
  });

  it('is false for a different module path', () => {
    expect(isEntryPoint('/somewhere/notzero-llm-recall.ts')).toBe(false);
  });

  it('is true only for this module URL', () => {
    const url = new URL('../eval/zero-llm-recall.ts', import.meta.url);
    expect(isEntryPoint(url.pathname)).toBe(true);
  });
});
