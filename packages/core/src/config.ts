import type { ChartSystemConfig } from '@agentix-e/nl2charts-spec';
import { DEFAULT_POLICY } from './guard.js';
import type { GuardPolicy } from './guard.js';

/**
 * The core side of the system configuration: the two numbers the runner spends and the one the
 * guard refuses on.
 *
 * `SYSTEM_CONFIG_KEYS` is the claim that makes the configuration a contract rather than a wish:
 * `tools/check-config-contract.mjs` unions this list with the other two consumers' lists and
 * compares it against the lever table in both directions. A path listed here and read nowhere
 * fails the per-field test in `test/config.test.ts`, because the value would arrive at the option
 * as the default and the assertion would see a number it could not have caused.
 */
export const SYSTEM_CONFIG_KEYS = ['budgets.maxRows', 'budgets.timeoutMs', 'guard.maxLength'] as const;

/** Exactly the fields of `RunnerConfig` this configuration owns. */
export interface RunnerOptionsFromConfig {
  readonly maxRows: number;
  readonly timeoutMs: number;
  readonly policy: GuardPolicy;
}

/**
 * Map the configuration onto the runner's options.
 *
 * The policy is spread from `DEFAULT_POLICY` rather than rebuilt: the banned-word and
 * banned-function lists are closed sets this package declares once, and a config that could name
 * them would be a second place to allow `drop table`. Only `maxLength` is a lever — a length is a
 * budget, and `withRowLimit`'s behaviour does not change with it.
 */
export function runnerOptionsOf(config: ChartSystemConfig): RunnerOptionsFromConfig {
  return {
    maxRows: config.budgets.maxRows,
    timeoutMs: config.budgets.timeoutMs,
    policy: { ...DEFAULT_POLICY, maxLength: config.guard.maxLength },
  };
}
