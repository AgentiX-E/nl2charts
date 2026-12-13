import { describe, expect, it } from 'vitest';
import { DEFAULT_SYSTEM_CONFIG, resolveSystemConfig } from '@agentix-e/nl2charts-spec';
import { DEFAULT_POLICY } from '../src/guard.js';
import { SYSTEM_CONFIG_KEYS, runnerOptionsOf } from '../src/config.js';

/**
 * The core adapter: three paths, each one landing on the option the runner reads.
 *
 * The per-field assertions are the point. A path claimed in `SYSTEM_CONFIG_KEYS` but read nowhere
 * would return the default here, and the test would compare 10,000 with 10,000 — so each field is
 * exercised with a value the default cannot be, which is the only way a test can tell "the mapping
 * read the config" from "the mapping returned a constant".
 */
describe('the runner reads the configuration it was given', () => {
  it('claims three paths and no others', () => {
    expect([...SYSTEM_CONFIG_KEYS]).toEqual(['budgets.maxRows', 'budgets.timeoutMs', 'guard.maxLength']);
  });

  it('lands a row ceiling on RunnerConfig.maxRows', () => {
    const { config } = resolveSystemConfig({ budgets: { maxRows: 250 } });
    expect(runnerOptionsOf(config).maxRows).toBe(250);
  });

  it('lands a wall clock on RunnerConfig.timeoutMs', () => {
    const { config } = resolveSystemConfig({ budgets: { timeoutMs: 5_000 } });
    expect(runnerOptionsOf(config).timeoutMs).toBe(5_000);
  });

  it('lands a statement length on GuardPolicy.maxLength', () => {
    const { config } = resolveSystemConfig({ guard: { maxLength: 4_096 } });
    expect(runnerOptionsOf(config).policy.maxLength).toBe(4_096);
  });

  it('keeps every closed set the guard owns, so a config cannot widen what may run', () => {
    const { config } = resolveSystemConfig({ guard: { maxLength: 4_096 } });
    const policy = runnerOptionsOf(config).policy;
    expect(policy.allowedKinds).toEqual(DEFAULT_POLICY.allowedKinds);
    expect(policy.bannedWords).toEqual(DEFAULT_POLICY.bannedWords);
    expect(policy.bannedFunctions).toEqual(DEFAULT_POLICY.bannedFunctions);
  });

  it('reproduces the shipped runner options when nothing is configured', () => {
    const options = runnerOptionsOf(DEFAULT_SYSTEM_CONFIG);
    expect(options).toEqual({ maxRows: 10_000, timeoutMs: 30_000, policy: DEFAULT_POLICY });
    // And byte-identically: the object is the same policy the guard declares, field for field.
    expect(options.policy).not.toBe(DEFAULT_POLICY);
    expect(options.policy).toEqual(DEFAULT_POLICY);
  });
});
