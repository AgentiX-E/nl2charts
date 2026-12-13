import type { ChartSystemConfig } from '@agentix-e/nl2charts-spec';
import type { MacSqlCardOptions } from './template.js';
import type { ShipmentPolicy } from './shipment.js';
import { DEFAULT_SHIPMENT_POLICY } from './shipment.js';

/**
 * The AI side of the system configuration: what a card may spend, what a prompt carries, and what
 * a gain has to clear to ship.
 *
 * This module is the answer to "can the combination an experiment found best be the combination the
 * product runs". The boundary is a mapping, not a copy: each function returns an options object of
 * the type the pipeline already takes, so there is no second pipeline to keep in step, and the
 * per-field test asserts that a value put into the configuration is the value that comes out of the
 * option — for every one of the twelve paths this package claims.
 */
export const SYSTEM_CONFIG_KEYS = [
  'budgets.cardTokens',
  'budgets.cardLines',
  'knowledge.linking',
  'knowledge.linkEvidence',
  'knowledge.samples',
  'knowledge.descriptions',
  'knowledge.interpret',
  'knowledge.plan',
  'knowledge.decompose',
  'judge.alpha',
  'judge.minDeltaPp',
  'judge.tokenTariff',
] as const;

/**
 * The card's options.
 *
 * `tokenBudget` is spread in only when the configuration names one: the shipped card is priced in
 * lines, and an option carrying `tokenBudget: undefined` is an option a caller can no longer tell
 * from an absent one — which is the shape of defect this repository has fixed three times. Absent
 * means absent.
 */
export function cardOptionsOf(config: ChartSystemConfig): MacSqlCardOptions {
  const budget = config.budgets.cardTokens;
  return {
    limit: config.budgets.cardLines,
    ...(budget === null ? {} : { tokenBudget: budget }),
  };
}

/** The prompt switches, in the shape `PipelineOptions` already takes. */
export interface KnowledgeSwitchesFromConfig {
  readonly linking: boolean;
  readonly linkEvidence: boolean;
  readonly interpret: boolean;
  readonly plan: boolean;
  readonly decompose: boolean;
  readonly prompt: { readonly samples: boolean; readonly descriptions: boolean };
}

export function knowledgeSwitchesOf(config: ChartSystemConfig): KnowledgeSwitchesFromConfig {
  return {
    linking: config.knowledge.linking,
    linkEvidence: config.knowledge.linkEvidence,
    interpret: config.knowledge.interpret,
    plan: config.knowledge.plan,
    decompose: config.knowledge.decompose,
    prompt: { samples: config.knowledge.samples, descriptions: config.knowledge.descriptions },
  };
}

/**
 * The shipment policy, spread from the shipped constant for the same reason the guard's policy is:
 * the three numbers are a budget the project can point at, and the config may move one of them
 * without silently resetting the other two to whatever this file happened to write.
 */
export function shipmentPolicyOf(config: ChartSystemConfig): ShipmentPolicy {
  return {
    ...DEFAULT_SHIPMENT_POLICY,
    alpha: config.judge.alpha,
    minDeltaPp: config.judge.minDeltaPp,
    tokenTariff: config.judge.tokenTariff,
  };
}
