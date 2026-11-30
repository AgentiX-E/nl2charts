# The optional chart advisor — the best measured choice, available in the product

The default chart path is deliberately free: `recommendChart(question, profiles)` reads the
question and the profiled result set and picks a mark with no model call. It is deterministic,
offline, and costs nothing. That is the right default for the common case, and all published
`text2vis` floors and leaderboard numbers are readings of it.

This guide is about the other, opt-in shape: when you are willing to spend a small model call to
pick the mark, the product exposes the same mechanism the experiments measure. It is not a
different codebase and it is not a promise on a slide — the experiment's answer and the product's
answer are held identical by tests.

## What the advisor changes, and what it does not

`assistedChartIR` first draws the table's own chart with `toChartIR`, then asks an advisor to name
a mark. Three properties of that order are load-bearing:

1. **The table is drawn first, always.** A result set nothing can chart stays a refusal whether or
   not an advisor is configured. Enabling a model never turns a refusal into a crash.
2. **The advisor chooses among marks the table can hold.** `admittedOptions` tries every mark
   through the same `toChartIR` that will draw the answer, so "drawable" cannot drift from "drawn".
3. **A mark the table cannot hold is a veto, recorded and counted.** It is never silently replaced
   by the table's mark as if the model had agreed. Optionally a second, shorter question (`repair`)
   asks over only the drawable marks.

```ts
import { assistedChartIR } from '@agentix-e/nl2charts-chart';
import { createChartAdvisor } from '@agentix-e/nl2charts-ai';

const advisor = createChartAdvisor(provider, { cache }); // any LlmProvider, weak or strong
const { ir, decision } = await assistedChartIR(question, rows, { advisor, repair: true });
// decision: { mark, source: 'model' | 'product', product, ...(veto | repaired) }
```

With no `advisor` (or with one and no `repair`), `assistedChartIR` returns exactly what `toChartIR`
returns. A caller who does not opt in pays nothing and sees no change.

## What the experiments actually measured

`eval/text2vis/llm.ts` asks a model to name one of the eleven drawable marks; `eval/out/llm.json`
records the reading over the 1,470 scored Text2Vis rows:

| arm | top-1 | shortlist | cost |
| --- | ---: | ---: | ---: |
| product default (`recommendChart`, zero model) | 45.17% (664) | — | ¥0 |
| LLM advisor, `deepseek-chat` (weak / non-reasoning) | 58.57% (861) | 67.07% | ¥0 on a warm cache |
| LLM advisor, `deepseek-reasoner` (strong / reasoning) | **59.52% (875)** | 67.89% | ¥0.00329 over the whole split (¥0.0000022/row) |

The weak and strong arms are a true pair: same prompt, same rows, same decode contract. The
reasoning model is better by 0.95 percentage points, which is the direction the strong-model
contract requires. Both beat the rule default by a wide margin (paired McNemar p ≈ 8e−32 / 8e−37;
364 and 363 rows the model alone got right against 113 and 98 the rule alone got right).

Cost is kept low on purpose. A one-word answer has a small completion budget
(`llm.ts:replyBudget`), the prompt has a fixed prefix the provider caches, and every request's
bytes, model and decode mode are part of the cache key — a repeated question costs nothing and a
decode-mode A/B cannot read a stale answer.

## Why the best experimental choice is already the product's choice

The standing tenth question asks whether the best combination measured in experiments reaches the
product without a split. For chart choice the answer is yes, by three mechanisms:

- **One prompt, two locations.** `MARK_GLOSS` in `packages/chart/src/assist.ts` is byte-for-byte
  the option wording `eval/text2vis/llm.ts` sends. `test/text2vis-ship.test.ts` compares them; a
  wording changed in one place and not the other fails the gate. The task the experiment measured
  is the task the product asks.
- **Row-aligned answers.** `artifactAdvisor` / `chartAdvisor` in `eval/text2vis/ship.ts` look up a
  recorded answer by the question it was given and refuse a question that is not a row they were
  handed. A one-row drift becomes an error, not a plausible-looking table.
- **A hard identity on the shipped path.** `shipReport` computes `decided` under the `model-holds`
  arbitration policy and then draws `shipped` with `assistedChartIR`; `assertShip` requires
  `decided === policy` row for row. On the 1,470-row split it reads 863 decided and 754 shipped —
  the 109-row difference is fully explained by vetoes (220 model hits taken away, 111 table hits
  returned), not by a path that quietly disagrees with the policy.

So there is no experiment/product divergence here: the strongest measured choice is a first-class,
provider-agnostic, opt-in path in the product. The default stays zero-model because that is a
cost and latency decision, not a capability gap.

## An honest boundary on the correctness reading

The vision-judge correctness numbers published for Text2Viz (e.g. the round-238 paired reading,
our default renderer 1.72/10 against LIDA's 4.53/10 over 94 rows) describe the **default
zero-model renderer**. The judge's render step runs `recommendChart`; it does not enable the
advisor. Those numbers are therefore a reading of the default shape, not of the product's upper
bound.

That is a scope statement, not a defect: changing the default render path would move the long-standing
floors and every leaderboard number taken with them. The next instrument under design renders the
opt-in advisor path into PNGs (using cached choices, so zero model calls) and grades it with the same
judge on the same rows. Until that reading exists, the honest statement is: the advisor is measured
to pick the right *chart type* far more often, and its effect on *judged correctness* is not yet
measured at the pixel level.

## See also

- [Guide 31](31-dispatchable-small-db-subset.md) — same-model competitor runs and paired readings.
- [Guide 30](30-same-model-competitor-run.md) — pinning training-free competitors.
- `docs/guide/03-first-chart.md` — `assistedChartIR`, `admittedOptions`, and the drawability rules.
- `docs/glossary.md` — "Paired instrument alignment", "Paired delta", "Paired instrument alignment".
