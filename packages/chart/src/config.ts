import type { ChartSystemConfig } from '@agentix-e/nl2charts-spec';

/**
 * The chart side of the system configuration: the two caps a drawn chart is held to.
 *
 * Both have shipped constants (`DEFAULT_MAX_SLICES`, `DEFAULT_MAX_SERIES`), and the parity test
 * beside this file asserts the table's defaults equal them. Two names for one number is allowed
 * only when something compares them; that is the same rule `graph-recipe-parity.test.ts` applies to
 * the graph recipe, and it is why the defaults are not re-declared here.
 */
export const SYSTEM_CONFIG_KEYS = ['style.maxSlices', 'style.maxSeries'] as const;

/** Exactly the fields of `RecommendOptions` this configuration owns. */
export interface RecommendOptionsFromConfig {
  readonly maxSlices: number;
  readonly maxSeries: number;
}

export function recommendOptionsOf(config: ChartSystemConfig): RecommendOptionsFromConfig {
  return { maxSlices: config.style.maxSlices, maxSeries: config.style.maxSeries };
}
