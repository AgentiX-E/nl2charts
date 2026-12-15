/**
 * The shipped combination, pinned to the reading that earned it.
 *
 * The benchmark promotes an arm by writing `eval/graph/default-arm.json`, and `promote.ts` refuses
 * a reading that does not earn it. That gate decides what the *benchmark* runs. It does not decide
 * what a *caller* gets: `GraphLlmOptions` defaults most mechanisms to off, a caller who leaves them
 * alone gets the library's defaults, and the library's defaults are not the arm the benchmark
 * measured — the arm turns most of them on. So "the best combination the experiment found" and "the combination the
 * product runs" were two facts joined by a paragraph in a report, which is the split this file
 * closes.
 *
 * `GRAPH_RECIPE` is the shipped combination, in the library, as data. These cases read the ledger
 * the benchmark writes and require the recipe to be the same object the arm resolves to, field by
 * field. A promotion to a different arm therefore cannot land until the recipe moves with it: the
 * promotion is one command (`promote.ts --adopt`) and that command writes both files.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GRAPH_RECIPE, shippedGraphOptions } from '@agentix-e/nl2charts-ai';
import { armMasksExamples, armOptionsOf, armUsesExemplars } from '../eval/graph/run.js';
import { recipeLiteralOf } from '../eval/graph/promote.js';

const ledger = JSON.parse(
  readFileSync(new URL('../eval/graph/default-arm.json', import.meta.url), 'utf8'),
) as { arm: string; evidence: { shots?: number } };

describe('the shipped recipe is the arm the ledger promoted', () => {
  it('names the arm the ledger promoted', () => {
    expect(GRAPH_RECIPE.arm).toBe(ledger.arm);
  });

  it('turns on exactly the switches that arm is', () => {
    // Field by field against the arm resolver rather than against a transcript of its answer: the
    // resolver is what the benchmark actually ran, so a field it gains in a later round is a field
    // this case requires the recipe to carry.
    const options = armOptionsOf(ledger.arm as Parameters<typeof armOptionsOf>[0]);
    for (const [key, value] of Object.entries(options)) {
      expect(GRAPH_RECIPE[key as keyof typeof options], `the recipe's ${key}`).toBe(value);
    }
    // And no switch beyond them: an extra key would be an option the arm never measured, shipped
    // under a name that says it did.
    const switches = Object.keys(GRAPH_RECIPE).filter(
      (key) => key !== 'arm' && key !== 'shots' && key !== 'maskedExamples',
    );
    expect(switches.sort()).toEqual(Object.keys(options).sort());
  });

  it('shows the number of examples the reading was taken at', () => {
    // A coordinate, not a detail: `llm-link-exemplar-mask` at k = 1 and at k = 3 are two prompts,
    // and the promoted reading was taken at one of them. Absent on an arm that shows none, which
    // is why the recipe's field is optional rather than zero.
    expect(GRAPH_RECIPE.shots).toBe(ledger.evidence.shots);
    expect(GRAPH_RECIPE.shots).toBe(armUsesExemplars(ledger.arm as Parameters<typeof armUsesExemplars>[0]) ? ledger.evidence.shots : undefined);
  });

  it('says whether the examples are masked, which the arm name states and the options do not', () => {
    // Masking is a property of the prompt block, not of `GraphLlmOptions`: the same eleven switches run
    // with unmasked examples and with masked ones, and the two score differently. Kept in the recipe
    // so a caller rebuilding the prompt from it does not silently pick the other one — and derived
    // from one place, so the runner that masks the block and a caller that reads the recipe cannot
    // disagree about which arms mask.
    expect(GRAPH_RECIPE.maskedExamples).toBe(armMasksExamples(ledger.arm as Parameters<typeof armMasksExamples>[0]));
  });
});

describe('shippedGraphOptions', () => {
  it('spreads into a generator call without a provider or an example source', () => {
    // The two things a recipe cannot carry: the provider (a caller's secret) and the example
    // retrieval (a caller's corpus). Everything else is a switch, and a switch a caller had to
    // retype is a switch that could be retyped differently.
    const options = shippedGraphOptions();
    expect(options).not.toHaveProperty('provider');
    expect(options).not.toHaveProperty('exemplars');
    expect(options).not.toHaveProperty('maxTokens');
    expect(options).toMatchObject({
      relationshipDirection: GRAPH_RECIPE.relationshipDirection,
      projection: GRAPH_RECIPE.projection,
      repair: GRAPH_RECIPE.repair,
      trimIdentifiers: GRAPH_RECIPE.trimIdentifiers,
      groupByNode: GRAPH_RECIPE.groupByNode,
      listColumns: GRAPH_RECIPE.listColumns,
      listTypes: GRAPH_RECIPE.listTypes,
      resolveValues: GRAPH_RECIPE.resolveValues,
      arrowProbe: GRAPH_RECIPE.arrowProbe,
    });
  });

  it('does not invent a switch for the store index, because the library spells that as an argument', () => {
    // `linkValues` is the runner's word for "this arm reads the store's values". In the library the
    // same fact is the presence of `valueOwners`: a generator handed no index cannot link, and one
    // handed an index links. A boolean here would be a switch that does nothing — the exact shape
    // of the `emptyRetry` hook that never fired, which this repository has already paid for once.
    expect(shippedGraphOptions()).not.toHaveProperty('linkValues');
    expect(GRAPH_RECIPE.linkValues).toBe(true);
  });

  it('returns a fresh object each call, so a caller cannot edit the shipped combination', () => {
    const first = shippedGraphOptions() as { repair?: string };
    first.repair = 'none';
    expect(shippedGraphOptions().repair).toBe(GRAPH_RECIPE.repair);
  });
});

describe('the writer that promote uses', () => {
  it('reproduces the file it wrote, byte for byte', () => {
    // The promotion path writes the recipe with the same function this asserts on, so an idempotent
    // literal is what makes "run `--adopt` twice" a no-op rather than a diff. Without this case the
    // writer could drift into a shape a human would not have written and the next round would see a
    // formatting commit instead of a promotion.
    const source = readFileSync(new URL('../packages/ai/src/graph-recipe.ts', import.meta.url), 'utf8');
    expect(source).toContain(recipeLiteralOf(GRAPH_RECIPE));
  });
});
