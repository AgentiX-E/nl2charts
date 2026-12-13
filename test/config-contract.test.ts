/**
 * The configuration contract: one table, and every field in it read by some consumer.
 *
 * The tests are grouped by the property they pin, not by the function they call, because the
 * defect this contract exists to prevent is a property across files: a lever that resolves to a
 * number nobody reads, or a consumer reading a path the table never declared. Both directions are
 * asserted here, and the second one is the direction that has no other witness — a field nobody
 * consumes looks exactly like a field that works until someone changes it.
 */
import { describe, expect, it } from 'vitest';
import {
  CONFIG_GROUPS,
  CONFIG_LEVERS,
  assertConfigContract,
  configContractIssues,
  leverAt,
  ChartSystemConfigSchema,
  DEFAULT_SYSTEM_CONFIG,
  SYSTEM_CONFIG_PATHS,
  configTrace,
  describeConfigTrace,
  resolveSystemConfig,
} from '@agentix-e/nl2charts-spec';
import { SYSTEM_CONFIG_KEYS as AI_KEYS } from '@agentix-e/nl2charts-ai';
import { SYSTEM_CONFIG_KEYS as CORE_KEYS } from '@agentix-e/nl2charts-core';
import { SYSTEM_CONFIG_KEYS as CHART_KEYS } from '@agentix-e/nl2charts-chart';

const codes = (fn: () => unknown): { code?: string; path?: unknown } => {
  try {
    fn();
    return {};
  } catch (error) {
    const branded = error as { code?: string; details?: { path?: unknown } };
    return { code: branded.code, path: branded.details?.path };
  }
};

describe('the table and the schema are one contract, checked both ways', () => {
  it('accepts the shipped table against its own schema keys', () => {
    expect(configContractIssues(CONFIG_LEVERS, SYSTEM_CONFIG_PATHS)).toEqual([]);
  });

  it('refuses a schema key the table does not declare', () => {
    const issues = configContractIssues(CONFIG_LEVERS, [...SYSTEM_CONFIG_PATHS, 'style.maxBars']);
    expect(issues).toEqual(['the schema names style.maxBars, which the lever table does not declare']);
  });

  it('throws, naming the path, when a table row has no schema field', () => {
    expect(() => assertConfigContract(CONFIG_LEVERS, SYSTEM_CONFIG_PATHS.slice(0, -1))).toThrow(
      'the configuration contract is inconsistent: the lever table declares judge.tokenTariff, which the schema does not accept',
    );
  });

  it('accepts the shipped table, and refuses to look up a path it does not declare', () => {
    expect(() => assertConfigContract(CONFIG_LEVERS, SYSTEM_CONFIG_PATHS)).not.toThrow();
    expect(leverAt('style.maxSlices').default).toBe(12);
    expect(() => leverAt('style.maxBars')).toThrow('the lever table does not declare style.maxBars');
  });

  it('refuses a table row the schema does not accept', () => {
    const issues = configContractIssues(
      CONFIG_LEVERS,
      SYSTEM_CONFIG_PATHS.filter((path) => path !== 'judge.alpha'),
    );
    expect(issues).toEqual(['the lever table declares judge.alpha, which the schema does not accept']);
  });
});

describe('the table is the single source', () => {
  it('declares seventeen levers across five groups, in table order', () => {
    expect(SYSTEM_CONFIG_PATHS).toHaveLength(17);
    expect(CONFIG_GROUPS).toEqual(['budgets', 'knowledge', 'style', 'guard', 'judge']);
    expect(SYSTEM_CONFIG_PATHS[0]).toBe('budgets.cardTokens');
    expect(SYSTEM_CONFIG_PATHS.at(-1)).toBe('judge.tokenTariff');
  });

  it('uses four kinds and no enum, so no closed set is copied into this package', () => {
    // The guard's statement kinds, the chart's lint rules and the card's policies each live in the
    // package that enforces them. A `kind: 'enum'` here would be a second answer to "which values
    // exist", and the copy that goes stale is always the one the validator reads.
    const kinds = new Set(CONFIG_LEVERS.map((lever) => lever.kind));
    expect([...kinds].sort()).toEqual(['count', 'flag', 'fraction', 'nullable-count']);
  });

  it('gives every lever a sentence saying why its default is that number', () => {
    for (const lever of CONFIG_LEVERS) {
      expect(lever.why.length).toBeGreaterThan(20);
      expect(lever.why).not.toContain('TODO');
    }
  });

  it('parses its own defaults, and refuses to be edited afterwards', () => {
    expect(ChartSystemConfigSchema.safeParse(DEFAULT_SYSTEM_CONFIG).success).toBe(true);
    expect(Object.isFrozen(DEFAULT_SYSTEM_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SYSTEM_CONFIG.budgets)).toBe(true);
    expect(() => {
      (DEFAULT_SYSTEM_CONFIG.budgets as { maxRows: number }).maxRows = 1;
    }).toThrow();
  });
});

describe('a rejection names the path in the caller’s own spelling', () => {
  it('refuses a value that is not an object at all, with an empty path', () => {
    expect(codes(() => resolveSystemConfig(null))).toEqual({ code: 'NL2C_E_INVALID_INPUT', path: '' });
    expect(codes(() => resolveSystemConfig([]))).toEqual({ code: 'NL2C_E_INVALID_INPUT', path: '' });
    expect(codes(() => resolveSystemConfig('budgets'))).toEqual({ code: 'NL2C_E_INVALID_INPUT', path: '' });
  });

  it('refuses a group that is not an object, naming the group', () => {
    expect(codes(() => resolveSystemConfig({ budgets: 12 }))).toEqual({
      code: 'NL2C_E_INVALID_INPUT',
      path: 'budgets',
    });
    expect(codes(() => resolveSystemConfig({ budgets: [] }))).toEqual({
      code: 'NL2C_E_INVALID_INPUT',
      path: 'budgets',
    });
  });

  it('refuses a group the table does not declare', () => {
    expect(codes(() => resolveSystemConfig({ theme: { dark: true } }))).toEqual({
      code: 'NL2C_E_INVALID_INPUT',
      path: 'theme',
    });
  });

  it('refuses a field the table does not declare, even inside a declared group', () => {
    expect(codes(() => resolveSystemConfig({ budgets: { cardTokenBudget: 400 } }))).toEqual({
      code: 'NL2C_E_INVALID_INPUT',
      path: 'budgets.cardTokenBudget',
    });
  });

  it('refuses a count below its floor, a fractional count, and a fraction outside [0,1]', () => {
    expect(codes(() => resolveSystemConfig({ budgets: { maxRows: 0 } })).path).toBe('budgets.maxRows');
    expect(codes(() => resolveSystemConfig({ budgets: { maxRows: 1.5 } })).path).toBe('budgets.maxRows');
    expect(codes(() => resolveSystemConfig({ style: { maxSlices: 1 } })).path).toBe('style.maxSlices');
    expect(codes(() => resolveSystemConfig({ judge: { alpha: 1.5 } })).path).toBe('judge.alpha');
    expect(codes(() => resolveSystemConfig({ judge: { alpha: -0.1 } })).path).toBe('judge.alpha');
    expect(codes(() => resolveSystemConfig({ knowledge: { linking: 'yes' } })).path).toBe('knowledge.linking');
  });

  it('refuses a token budget too small to hold a card, and accepts the floor itself', () => {
    expect(codes(() => resolveSystemConfig({ budgets: { cardTokens: 31 } })).path).toBe('budgets.cardTokens');
    expect(resolveSystemConfig({ budgets: { cardTokens: 32 } }).config.budgets.cardTokens).toBe(32);
  });

  it('carries the validator’s own code beside the path, so a caller can branch on the kind', () => {
    const rejected = codes(() => resolveSystemConfig({ style: { maxSeries: 0 } }));
    expect(rejected.path).toBe('style.maxSeries');
    expect(typeof (rejected as { code?: string }).code).toBe('string');
  });
});

describe('a partial configuration merges per field, not per group', () => {
  it('keeps a group’s other fields at their defaults', () => {
    const { config } = resolveSystemConfig({ budgets: { maxRows: 500 } });
    expect(config.budgets.maxRows).toBe(500);
    expect(config.budgets.timeoutMs).toBe(30_000);
    expect(config.budgets.cardLines).toBe(40);
    expect(config.budgets.cardTokens).toBeNull();
  });

  it('does not mutate the defaults it merged over', () => {
    resolveSystemConfig({ style: { maxSlices: 5 } });
    expect(DEFAULT_SYSTEM_CONFIG.style.maxSlices).toBe(12);
  });

  it('accepts an empty configuration as the defaults, field for field', () => {
    expect(resolveSystemConfig().config).toEqual(DEFAULT_SYSTEM_CONFIG);
  });

  it('resolves a caller’s null back to unbudgeted rather than to a number', () => {
    const { config } = resolveSystemConfig({ budgets: { cardTokens: null } });
    expect(config.budgets.cardTokens).toBeNull();
  });
});

describe('the trace says why, and says when it is not the shipped reason', () => {
  it('prints one entry per lever, in table order, with the path spelled the same', () => {
    const { trace } = resolveSystemConfig();
    expect(trace).toHaveLength(17);
    expect(trace.map((entry) => entry.key)).toEqual([...SYSTEM_CONFIG_PATHS]);
  });

  it('explains a default with the default’s own sentence', () => {
    const { trace } = resolveSystemConfig();
    const entry = trace.find((candidate) => candidate.key === 'style.maxSlices');
    expect(entry?.value).toBe(12);
    expect(entry?.reason).toContain('the curve the corpus priced');
  });

  it('marks a value that is not the shipped one as the caller’s', () => {
    const { trace } = resolveSystemConfig({ judge: { alpha: 0.01 } });
    const entry = trace.find((candidate) => candidate.key === 'judge.alpha');
    expect(entry).toEqual({ key: 'judge.alpha', value: 0.01, reason: 'set by the caller' });
  });

  it('reads the trace off any configuration, not only a resolved one', () => {
    const changed = { ...DEFAULT_SYSTEM_CONFIG, guard: { maxLength: 1_000 } };
    expect(configTrace(changed).find((entry) => entry.key === 'guard.maxLength')?.reason).toBe('set by the caller');
  });

  it('renders aligned lines, because an unaligned trace is a trace nobody reads', () => {
    const lines = describeConfigTrace(configTrace(DEFAULT_SYSTEM_CONFIG));
    expect(lines).toHaveLength(17);
    // Every reason starts at the same column, which needs both columns padded: `null` beside
    // `10000` is one character against five, and padding only the keys leaves the sentences ragged.
    const columns = new Set(lines.map((line) => {
      const reason = configTrace(DEFAULT_SYSTEM_CONFIG)[lines.indexOf(line)]?.reason ?? '';
      return line.lastIndexOf(`  ${reason}`);
    }));
    expect(columns.size).toBe(1);
    expect(lines[0]).toContain('budgets.cardTokens      null');
  });
});

describe('every declared lever is consumed, and every consumed path is declared', () => {
  const claimed = [...CORE_KEYS, ...CHART_KEYS, ...AI_KEYS];

  it('claims each path exactly once across the three consumers', () => {
    expect(new Set(claimed).size).toBe(claimed.length);
    expect([...claimed].sort()).toEqual([...SYSTEM_CONFIG_PATHS].sort());
  });

  it('names only paths the table declares', () => {
    for (const key of claimed) expect(SYSTEM_CONFIG_PATHS).toContain(key);
  });

  it('leaves no declared lever unclaimed', () => {
    for (const path of SYSTEM_CONFIG_PATHS) expect(claimed).toContain(path);
  });

  it('splits the seventeen-entry claim the way the five groups are read', () => {
    const byPrefix = (prefix: string): number => claimed.filter((key) => key.startsWith(prefix)).length;
    expect(byPrefix('budgets.')).toBe(4);
    expect(byPrefix('knowledge.')).toBe(7);
    expect(byPrefix('style.')).toBe(2);
    expect(byPrefix('guard.')).toBe(1);
    expect(byPrefix('judge.')).toBe(3);
  });
});
