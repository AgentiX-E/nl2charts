/**
 * The combination this library ships, as data — the arm the benchmark's pool reading promoted.
 *
 * The benchmark has one gate that decides which arm runs when nobody says (`promote.ts`), and it
 * refuses an arm that does not earn the default on three columns over one denominator. That gate
 * decides what the *benchmark* runs. It does not reach a *caller*: `GraphLlmOptions` has ten
 * switches, a caller who leaves them alone gets the library's defaults, and the library's defaults
 * are **not** the arm that was measured — the promoted arm turns on `repair`, `trimIdentifiers`,
 * `linkValues` and the fit, and none of those is a default. So the best combination the experiment
 * found and the combination the product ran were two facts joined by a paragraph in a report.
 *
 * This file is that paragraph, as an assertion. `GRAPH_RECIPE` names every switch the promoted arm
 * resolves to, and `test/graph-recipe-parity.test.ts` reads `eval/graph/default-arm.json` and
 * requires the two to agree field by field. A promotion to another arm therefore cannot land
 * without moving this file: `promote.ts --adopt` writes both, and CI refuses the push that updates
 * only one.
 *
 * ## What the recipe deliberately does not carry
 *
 * - **The provider.** A caller's key and model, not a measurement.
 * - **The example source.** The arm's examples are retrieved from a corpus the caller owns; the
 *   recipe states the *count* and whether they are masked, which are the two things that change the
 *   prompt bytes.
 * - **The store index.** `linkValues` is the runner's word for "this arm reads the store's values".
 *   In the library the same fact is the presence of `valueOwners`, so a boolean here would be a
 *   switch that does nothing — the shape of the `emptyRetry` hook that never fired.
 * - **Options the arm does not vary.** `withSchema` and `prune` are the library's measured defaults
 *   (rounds 292 and 294), stated where they are used. A recipe that restated them could disagree
 *   with them, and the disagreement would look like a configuration.
 */
import type { GraphLlmOptions } from './graph-llm.js';

/**
 * One arm, as the ten switches it resolves to plus the four coordinates that make it re-runnable.
 *
 * The ten are `armOptionsOf`'s answer, which is what the pool reading was taken at. The four are
 * the identifiers a reader needs to know *which* prompt the switches describe: the arm's name, how
 * many worked examples it showed, whether those examples were masked, and — in the ledger, not
 * here — the commit and the sample count.
 */
export interface GraphRecipe {
  /** The arm name, identical to the ledger's, so a reading can be found from the recipe. */
  readonly arm: string;
  /** Worked examples the prompt showed per question, absent on an arm that shows none. */
  readonly shots?: number;
  /** Whether the examples are masked, i.e. renamed so they can cross a schema boundary. */
  readonly maskedExamples: boolean;
  readonly relationshipDirection: 'unstated' | 'stored';
  readonly projection: 'unstated' | 'asked';
  readonly repair: 'none' | 'arrows';
  readonly trimIdentifiers: boolean;
  /** Whether the arm reads the store's values at all. See the note above on `valueOwners`. */
  readonly linkValues: boolean;
  readonly groupByNode: boolean;
  readonly listColumns: boolean;
  readonly listTypes: boolean;
  readonly emptyRetry: 'off' | 'diagnosed' | 'blind';
  readonly resolveValues: boolean;
}

/**
 * The promoted arm: three masked cross-schema examples, the arrow repair, the identifier trim, the
 * store's spelling, the fit to the column's convention, and the empty-result turn.
 *
 * Its `emptyRetry` is `'diagnosed'` because the arm that earned 80.88% on 2,348 questions ran with
 * it: the turn is the one thing this arm has that the 79.22% arm did not, and the pair is a paired
 * reading of the turn alone (68 questions won, 29 lost, exact McNemar p = 9.3e-05). The turn costs
 * 0.30pp of the executable column — seven first attempts where the store rejected the statement and
 * a later pass answered anyway — and that column is measured on the first pass's statement, which
 * this turn does not build. The gate states the difference in standard errors (1.24, inside the
 * noise of 2,348 questions) rather than in points, because a gate that refuses what it cannot
 * resolve would have refused this arm.
 */
export const GRAPH_RECIPE: GraphRecipe = {
  "arm": "llm-link-exemplar-mask-resolve-retry",
  "shots": 3,
  "maskedExamples": true,
  "relationshipDirection": "unstated",
  "projection": "unstated",
  "repair": "arrows",
  "trimIdentifiers": true,
  "linkValues": true,
  "groupByNode": false,
  "listColumns": false,
  "listTypes": false,
  "emptyRetry": "diagnosed",
  "resolveValues": true
};

/** The switches a generator reads, which is every recipe field that is an option of one. */
export type ShippedGraphOptions = Omit<
  GraphLlmOptions,
  'provider' | 'exemplars' | 'maxTokens' | 'temperature' | 'valueOwners'
> & {
  /**
   * Read by `createGraphAsk`, not by the generator: the empty-result turn is the asker's, and the
   * recipe states it here because a caller assembling the two halves needs one object.
   */
  readonly emptyRetry: 'off' | 'diagnosed' | 'blind';
};

/**
 * The recipe as arguments: `createGraphLlmGenerator({ ...shippedGraphOptions(), provider })`.
 *
 * A fresh object per call, so a caller that edits what it was given cannot change what the next
 * caller gets. The store index is not a field here on purpose — a caller that wants the values
 * linked passes `valueOwners`, and one that does not, does not; the recipe's `linkValues` says
 * which of those the measured arm did.
 */
export function shippedGraphOptions(): ShippedGraphOptions {
  return {
    relationshipDirection: GRAPH_RECIPE.relationshipDirection,
    projection: GRAPH_RECIPE.projection,
    repair: GRAPH_RECIPE.repair,
    trimIdentifiers: GRAPH_RECIPE.trimIdentifiers,
    groupByNode: GRAPH_RECIPE.groupByNode,
    listColumns: GRAPH_RECIPE.listColumns,
    listTypes: GRAPH_RECIPE.listTypes,
    resolveValues: GRAPH_RECIPE.resolveValues,
    emptyRetry: GRAPH_RECIPE.emptyRetry,
  };
}
