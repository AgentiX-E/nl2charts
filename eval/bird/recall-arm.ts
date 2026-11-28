/**
 * The harness side of the recall lever, kept in its own module so it can be tested without
 * loading the 10k-line execution driver.
 *
 * r226 priced a zero-LLM column-recall seam with a hash embedding and r227 wired that seam into
 * the product's public `createPipeline().ask`. This module is the corresponding opt-in on the
 * *execution* harness: an Arm that sets `recall: 'hash'` gets a deterministic, offline, keyless
 * EmbeddingProvider handed to the same `createPipeline` seam the product uses. The union arm and
 * the lexical arm then differ by exactly one lever (the injected recaller), so a dispatched
 * EX/R-VES delta is attributable to that lever and nothing else.
 *
 * No key, no network, no cost: the hash provider is deterministic, so the execution arm is
 * reproducible and its embedding spend is zero. A future provider (embedding-3, a user-supplied
 * EmbeddingProvider) plugs in here without touching the driver.
 */
import { createHashEmbeddingProvider } from '@agentix-e/nl2charts-ai';
import type { EmbeddingProvider } from '@agentix-e/nl2charts-ai';

/** The recall lever a harness Arm may carry. Absent means the shipped lexical-only prompt. */
export type HarnessRecall = 'hash';

/** The subset of an Arm that decides a recall provider. Structural, so tests need no full Arm. */
export interface RecallBearing {
  readonly recall?: HarnessRecall;
}

/**
 * The single decision of the harness recall lever.
 *
 * Absent lever -> `undefined`, so the caller omits `recallProvider` and `createPipeline` renders
 * the byte-identical lexical prompt with no embed call (r227's default). `hash` -> a fresh
 * deterministic provider: two arms dispatched in one run get independent but identical oracles,
 * so neither can perturb the other and the reading is reproducible.
 */
export function recallProviderFor(arm: RecallBearing): EmbeddingProvider | undefined {
  return arm.recall === 'hash' ? createHashEmbeddingProvider() : undefined;
}
