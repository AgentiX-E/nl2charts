# The configuration a caller can see

Every product has switches. The question this guide answers is narrower and more useful: **which
switches can you see, and how do you know the product is actually reading them?**

Until round 353 this library had the switches but not the answer. A card budget lived in one option
object, a row ceiling in another, three shipment thresholds in a third, and the two chart caps as
constants. A caller who wanted "the card at 400 tokens, at most 5,000 rows, and a chart that stops at
eight slices" had to find four call sites and hope none of them ignored what it was given — which is
exactly what one of them did for a while.

## The object

```ts
import { resolveSystemConfig } from '@agentix-e/nl2charts-spec';
import { cardOptionsOf } from '@agentix-e/nl2charts-ai';
import { runnerOptionsOf } from '@agentix-e/nl2charts-core';
import { recommendOptionsOf } from '@agentix-e/nl2charts-chart';

const { config, trace } = resolveSystemConfig({ budgets: { cardTokens: 400 } });

renderMacSqlCard(schema, cardOptionsOf(config));   // the card, trimmed to 400 tokens
createRunner({ engine, ...runnerOptionsOf(config) }); // 5,000 rows, 30 s, the same guard policy
toChartIR(profiles, recommendOptionsOf(config));   // twelve slices, twenty series
```

Five groups, seventeen levers, and each one lands on an option object of the type the pipeline
already takes — there is no second pipeline to keep in step.

| path | kind | default | what it moves |
|---|---|---|---|
| `budgets.cardTokens` | count or null | `null` | the card's token budget; `null` is the line budget |
| `budgets.cardLines` | count | `40` | the card's line budget, when no token budget is set |
| `budgets.maxRows` | count | `10000` | the most rows one statement may return |
| `budgets.timeoutMs` | count | `30000` | the wall clock one statement may take |
| `knowledge.linking` | flag | `true` | the "likely columns" hint above the question |
| `knowledge.linkEvidence` | flag | `false` | let the linker read the evidence line too |
| `knowledge.samples` | flag | `false` | enum sample values in the schema card |
| `knowledge.descriptions` | flag | `true` | column comments in the schema card |
| `knowledge.interpret` | flag | `false` | a one-sentence reading of the question first |
| `knowledge.plan` | flag | `false` | a query plan before the statement |
| `knowledge.decompose` | flag | `false` | sub-questions with their own statements |
| `style.maxSlices` | count | `12` | the most slices a pie or funnel may carry |
| `style.maxSeries` | count | `20` | the most groups a second grouping may name |
| `guard.maxLength` | count | `100000` | the longest statement the guard will read |
| `judge.alpha` | fraction | `0.05` | the level a paired reading is held to |
| `judge.minDeltaPp` | count | `1` | the smallest gain worth switching for |
| `judge.tokenTariff` | count | `5` | points required per 1× extra cost |

## The trace

Every resolved value carries the sentence that says why it is that value. A default prints the
reason the repository measured it; anything else prints `set by the caller`.

```text
budgets.cardTokens      null   null is unbudgeted: every reading of this card was taken under the
                               line budget, and the paired dev dispatch of 300/400/800-token cards
                               lost 13.2-15.7pp (p < 1e-32) for 29-41% fewer prompt tokens, so the
                               budget stays opt-in
budgets.maxRows         10000  the runner's ceiling before a chart is drawn from a sample rather
                               than the result
judge.alpha             0.01   set by the caller
```

That last line is the important one. **A configuration that is not the shipped one is a deployment,
not a fork, and the trace is what tells the two apart** — you can read a support ticket's trace and
know in one glance whether the numbers on the screen came from the defaults this repository measured
or from something someone typed.

## What a rejection looks like

The schema is strict at every level, and an unknown key is refused by name rather than ignored:

```ts
resolveSystemConfig({ budgets: { cardTokenBudget: 400 } });
// Nl2ChartsError: configuration rejected at budgets.cardTokenBudget:
//   Unrecognized key: "cardTokenBudget"   (code NL2C_E_INVALID_INPUT, details.path)
```

A misspelled lever that is silently dropped is the worst outcome available here: the deployment runs
for a month with the flag it *thought* it set, and the only symptom is a number that is slightly
wrong. So the typo is an error, and the error names the line.

## What is deliberately not configurable

- **The graph arm.** `GRAPH_RECIPE` (guide 66) is the combination the Cypher board measured, and
  `promote.ts` is the only writer that may change it. A `graph.*` group here would be a second answer
  to "which arm runs", and the second answer is always the one nobody measured.
- **Closed sets.** The guard's statement kinds and banned words, the chart's fifteen lint rules, the
  card's two trim policies — each is declared once, in the package that enforces it. A configuration
  that could name them would be a place to allow `drop table`.
- **The provider.** A key and a model name are facts about your account, not measurements of this
  library. `LlmProvider` and `EmbeddingProvider` are the interfaces for those, and they are the right
  place for them.
- **The measured combination itself.** The defaults *are* the combination this repository ships, and
  the trace proves a run used them. Nothing here can promote a new one: that is a paired reading, a
  shipment decision (`adjudicateShipment`), and a commit that moves the table.

## How the claim is checked

`pnpm gate:config` reads the table, the three consumers' `SYSTEM_CONFIG_KEYS` and this guide's table,
and compares all three **in both directions**:

- a lever no package reads fails — that is the switch that changes nothing;
- a path a package reads and the table does not declare fails — that is a line that cannot run;
- a lever this guide does not document fails, and so does a path documented here that does not exist.

`node tools/check-config-contract.mjs --self-test` mutates the inputs nine ways and requires every
mutation to be refused, including the control: the shipped tree must be accepted, because a gate that
refuses everything proves nothing.

## What a non-default value does not promise

It does not promise a better benchmark row. `knowledge.plan: true` is a lever the board has not
priced; the trace will say `set by the caller`, and that is all it will say. The rule this library
holds to is the one in guide 66: a combination ships when a paired reading with a 95% interval above
zero says it may, not when a caller turns it on.
