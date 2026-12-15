# Shipping the combination the benchmark measured

A benchmark produces one number per arm. The number is only usable by the product if the product can
be put into the state that number describes — and until round 328 it could not, at least not by
reading anything the benchmark wrote.

## The split

Three facts decided what the product did, and they lived in three places:

| fact | where it lived | what kept it true |
|---|---|---|
| which arm runs when nobody says | `eval/graph/default-arm.json` | `promote.ts` refuses an arm that has not earned it |
| what that arm *is* — eleven switches | `armOptionsOf` in `eval/graph/run.ts` | the benchmark's own tests |
| what a caller gets | the library's defaults | nothing |

The third row is the gap. `GraphLlmOptions` defaults most mechanisms to off; the promoted arm
turns on `repair`, `trimIdentifiers`, the store's spelling, the fit and the empty-answer arrow
probe, and shows three masked examples. A caller who read the benchmark's headline — 79.22% execution accuracy on 2,348
questions, round 326 — and then called `createGraphLlmGenerator({ provider })` was running a different
product than the one that scored 79.22%, and nothing in either repository said so.

## The fix: a recipe, and a test that reads both sides

`GRAPH_RECIPE` (`packages/ai/src/graph-recipe.ts`) is the arm as data: the eleven switches plus the
three coordinates that identify the *prompt* rather than the options.

```ts
import { GRAPH_RECIPE, shippedGraphOptions } from '@agentix-e/nl2charts-ai';

GRAPH_RECIPE.arm;            // 'llm-link-exemplar-mask-resolve-retry-arrow'
GRAPH_RECIPE.shots;          // 3 — worked examples per question
GRAPH_RECIPE.maskedExamples; // true — the examples are renamed, so they may cross a schema
GRAPH_RECIPE.arrowProbe;     // true — EMPTY is first retried with every arrow reversed

const shipped = shippedGraphOptions();
createGraphLlmGenerator({ ...shipped, provider, exemplars: myExamples });
createGraphAsk({
  ports,
  delegate,
  emptyRetry: shipped.emptyRetry, // the asker reads these two, not the generator
  arrowProbe: shipped.arrowProbe,
});
```

The split matters: `shippedGraphOptions()` returns one object because a caller assembling the two
halves needs one recipe, but `emptyRetry` and `arrowProbe` are options of `createGraphAsk` and the
generator ignores them. A snippet that spread the whole object into the generator only would run
the generator correctly and leave both asker switches at their defaults — the arrow probe off.

`test/graph-recipe-parity.test.ts` reads `eval/graph/default-arm.json` and requires the two to agree
**field by field**, in the direction that matters: every switch the arm resolves to must appear in the
recipe with the same value, and the recipe may carry no switch the arm does not have. A promotion to
another arm therefore cannot land without moving the recipe, because `promote.ts --adopt` writes both
files in one command and CI refuses the push that updates only one.

## What the recipe deliberately does not carry

- **The provider.** A caller's key and model, not a measurement.
- **The example source.** The arm's examples come from a corpus the caller owns. The recipe states the
  count and whether they are masked, which are the two things that change the prompt bytes.
- **The store index.** `linkValues` is the runner's word for "this arm reads the store's values"; in
  the library the same fact is the presence of `valueOwners`. A boolean here would be a switch that
  does nothing, which is the exact shape of a hook this repository has already paid for once.
- **Options the arm does not vary.** `withSchema` and `prune` are the library's measured defaults
  (rounds 292 and 294), stated where they are used. A recipe that restated them could disagree with
  them, and the disagreement would look like configuration.

## The one switch that was a gap, and what closed it

Through round 328 `GRAPH_RECIPE.emptyRetry` was `'off'` while the library's default for
`createGraphAsk` was `'diagnosed'`: the promoted reading had run without the empty-result turn, so the
product was running a mechanism the benchmark had never priced. The recipe said what was measured —
which was right — but the divergence was real and pointed the other way from the usual drift.

Round 329 closed it by measuring the turn on the arm it would ship with:
`llm-link-exemplar-mask-resolve-retry` is the shipped arm plus the turn, and one pool dispatch read
**80.88% against 79.22%** (68 questions won, 29 lost, p = 9.3 × 10⁻⁵, every graph up). The recipe now
carries `'diagnosed'`, and the library and the benchmark agree.

The interesting part is how it got past the gate, because a gate that is talked into a decision is not
a gate:

- the third column fell by 0.30pp, and the gate had been refusing any fall at all;
- reading `eval/graph/executable.ts` shows the column is scored on the **first pass's** statement, and
  the turn is built after a first pass whose prompt it does not touch — so the turn has no channel to
  the column it was refused on, and the difference was sampling;
- so both guards are now stated in standard errors (`GUARD_SIGMAS = 1.96`), the same 95% bar the win
  must clear, and 0.30pp on 2,348 questions is 1.24σ.

A gate may not act on a difference its denominator cannot resolve. That is the sentence to keep.

## Round 364: the arrow probe

`llm-link-exemplar-mask-resolve-retry-arrow` adds one deterministic step to the shipped arm: when a
statement ran and returned no rows, reverse every directed relationship pattern and run the statement
again before `emptyRetry` spends a second model turn. A replay over the frozen 2,348-question
artifacts priced the probe at 12 fixed of 33 covered empties, and the round 364 pool dispatch measured
the whole arm: **1,978/2,348 = 84.24% EX** against 80.88% (151 questions won, 72 lost, exact McNemar
p = 1.31e-7), PSJS 0.9001, executable 99.57%, every graph up, ¥16.79 against ¥17.53. The probe was
adopted on 75 questions (69 ended correct) and added no model call: it intercepts EMPTY before the
turn and saves that call on every adopted reversal. All 29 boolean-gold questions stayed correct.

The promotion ran through the same gate and the same one command: `promote.ts --adopt` moved
`eval/graph/default-arm.json`, `GRAPH_RECIPE` (now with `arrowProbe: true`) and the workflow default
together. The gap that remains on the product side is that MCP's graph tools still assemble
`createGraphAsk` without reading the recipe; that is the next round's first item.

## Checking the endpoint before paying for a graph

`npx tsx eval/graph/probe.ts` sends one request (eight tokens, temperature 0) to the endpoint the
runner would use and exits non-zero if it is gone. It runs in `graph-real.yml` before the corpus is
fetched and the graph loaded:

```
- name: Probe the endpoint before paying for a graph
  if: inputs.arm != 'rules'
  run: npx tsx eval/graph/probe.ts
```

Why it exists: round 327 dispatched three wide-evidence jobs at once, they collapsed (78.69 → 55.74 →
0.82), and the serial retry answered **nothing** — 1,098 of 366 questions came back
`NL2C_E_LLM_UNAVAILABLE` after fifty minutes of job time. Both runs were refused, correctly, by the
sample guard and the provider guard. Both were refused at the end. The probe asks the same question at
minute one, and what it cannot promise — that the endpoint holds for the next hour — is what those two
guards still do.
