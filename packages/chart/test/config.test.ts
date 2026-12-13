import { describe, expect, it } from 'vitest';
import { DEFAULT_SYSTEM_CONFIG, resolveSystemConfig } from '@agentix-e/nl2charts-spec';
import { DEFAULT_MAX_SLICES, DEFAULT_MAX_SERIES } from '../src/recommend.js';
import { SYSTEM_CONFIG_KEYS, recommendOptionsOf } from '../src/config.js';

/**
 * The chart adapter, and the parity that lets two names hold one number.
 *
 * `DEFAULT_MAX_SLICES` and `DEFAULT_MAX_SERIES` are the shipped constants `toChartIR` reads. The
 * configuration table holds the same two numbers. Both spellings are allowed only because this file
 * compares them: a default that drifts from the constant would be a config that says twelve while
 * the product draws twenty, and every cue reading would be priced against a chart nobody ships.
 */
describe('the recommender reads the configuration it was given', () => {
  it('claims two paths and no others', () => {
    expect([...SYSTEM_CONFIG_KEYS]).toEqual(['style.maxSlices', 'style.maxSeries']);
  });

  it('lands a slice cap on RecommendOptions.maxSlices', () => {
    const { config } = resolveSystemConfig({ style: { maxSlices: 8 } });
    expect(recommendOptionsOf(config).maxSlices).toBe(8);
  });

  it('lands a series cap on RecommendOptions.maxSeries', () => {
    const { config } = resolveSystemConfig({ style: { maxSeries: 6 } });
    expect(recommendOptionsOf(config).maxSeries).toBe(6);
  });

  it('agrees with the shipped constants, so the two names cannot drift', () => {
    const options = recommendOptionsOf(DEFAULT_SYSTEM_CONFIG);
    expect(options.maxSlices).toBe(DEFAULT_MAX_SLICES);
    expect(options.maxSeries).toBe(DEFAULT_MAX_SERIES);
  });

  it('accepts the smallest legal caps the schema allows', () => {
    const { config } = resolveSystemConfig({ style: { maxSlices: 2, maxSeries: 1 } });
    expect(recommendOptionsOf(config)).toEqual({ maxSlices: 2, maxSeries: 1 });
  });
});
