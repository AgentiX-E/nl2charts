# Reading LIDA at the source — a training-free Text2Viz peer, checked mechanism by mechanism

Round 234 performs for Text2Viz what round 232 did for Text2SQL: it reads a leading **training-free**
competitor at the source, line by line, and checks each mechanism against this repository. The
subject is **LIDA** (`microsoft/lida`, 3,299 stars, MIT, pinned at commit
`d892e20be0cf8263644f2575f097ccecebebf812`), the visualization half of the same team's work behind
the Text2Vis corpus we already score against. It had been listed as a competitor in the internal
whitepaper for many rounds but, like OpenSearch-SQL before it, had never actually been read at the
source. This guide records the reading and its honest conclusion: **every mechanism either is not a
gap for a question-answering product, is already priced, or would move a judge-measured number
without an offline, zero-cost way to validate it. No code change, no leaderboard change, no
dispatch.**

## What was read

Ten component files were read in full from the pinned tree: `vizgenerator.py`, `vizrepairer.py`,
`vizevaluator.py`, `vizrecommender.py`, `scaffold.py`, `goal.py`, `summarizer.py`, `executor.py`,
`infographer.py` and `manager.py`. LIDA's own pipeline, as its README states, is
**Summarizer → Goal Explorer → VisGenerator → Infographer**. It is training-free and model-agnostic
through `llmx`, which is why it is the right peer for the "no fine-tuning" constraint.

## Five mechanisms, checked three ways

Each mechanism is judged **covered / priced-and-rejected / uncovered**, with the test for a real
work item being stricter: uncovered *and* offline-TDD-verifiable *and* zero-LLM *and* either
leaderboard-neutral or demonstrably scoring.

| LIDA mechanism | Source | Status here |
|---|---|---|
| Six-dimension vision evaluation (bugs, transformation, compliance, type, encoding, aesthetics; each 1–10 with rationale) | `vizevaluator.py:9-24` | **Priced and rejected.** `judge.ts` registers exactly two dimensions in one call (`judge.ts:64-65`, `916-933`), pinned by `test/text2vis-judge.test.ts:191-195`. Adding dimensions needs a vision LLM call per extra dimension and moves the two judge means; the deterministic `lint.ts:14-30` already guards the bugs/type/encoding subset offline. The `<5` gates in LIDA are a prompt string, not a code check (`vizevaluator.py:54-55` parses JSON only) — our typed two-score parse is the stricter form. |
| Feedback-driven self-repair | `vizrepairer.py:21-43` | **Not the same mechanism; the local variant is priced.** LIDA passes an evaluator's feedback back and rewrites code, with "ONLY apply feedback that are CORRECT" as a prompt line (`:37`), no code guard. Ours re-asks a refused row with a narrower choice set (`repair.ts:1-38`, `ship.ts:451-456`) and gates every answer through `toChartIR` (`assist.ts:126-142`). The local repair arm is priced and rejected in `baseline.json` (llm.repair, verdict rejected, 22 vs the table's 20). |
| Single-value reference line (axvline/axhline + a `0.2f` legend) | `scaffold.py:21` | **Uncovered, but not a valid offline work item.** `candidates.ts:40-42` maps a single measure to `bar`; `matplotlib.ts:18-24` deliberately refuses a gauge ("a value with no scale: no ceiling/target/band"), recorded at `guide/03-first-chart.md:594-595`. Adding a reference line changes the rendered PNG, so it moves both judge means with no offline way to validate the gain — the exact reason a change needs a dispatch, which this round does not propose. |
| GoalExplorer / VizRecommender / Infographer | `goal.py:31-49`, `vizrecommender.py:49-86`, `infographer.py:28-62` | **Product-form difference, not a gap.** These start from *a dataset* and propose what to look at. Our `recommend.ts:11-24` takes *a user question* as required input (`candidates.ts:15-42` only ranks marks from the data side). Generating a user's question for them is a different product, not a missing capability of a question-answering system. |
| Field semantic types (company/city/longitude/latitude + description) | `summarizer.py:14,86-87` | **Uncovered, but needs external geometry.** LIDA fills these with an LLM (`:93-116`) and `goal.py:9` then proposes maps. Our `profile.ts:144-157` types four classes; a scatter needs two measures (`recommend.ts:1098-1100`) and a map needs registered geometry (`support.ts:58-59`), which the matplotlib path does not carry. No corpus rows label a map, so there is nothing to validate against offline. |

## A systematic check for the same defect family

The last two rounds each fixed a reader-facing number that broke at its boundary — round 231's
condition-gate `worstFold` (a never-firing gate printed a false perfect) and round 233's
`describeRender` (an empty render printed `NaN%`). This round swept every `describe*` printer in
`eval/text2vis`, `eval/bird` and `packages/*/src` for the same pattern. The result is that the family
is already closed: printers use `Math.max(1, scored)` or `scored === 0 ? 0 : …` guards
(`census.ts:1720,1733`, `llm.ts:742`, `profile.ts:433-435`, `rule.ts:548-558`), and `judge.ts`'s mean
takes a non-empty tuple type `[number, ...number[]]` (`judge.ts:764`) so an empty set cannot compile —
its own comment records that this was a defect removed from two report fields. No new confirmed
instance exists, so none is invented.

> **Revision (round 251).** The "zero LLM" landing gate applied below was a Text2SQL cost rule
> carried into a Text2Viz path that standing rule 16 explicitly opens to models. Round 251 shipped
> the generation mechanism this audit declined to land, behind a static allowlist: see
> [guide 39](39-generation-arm.md). The five-mechanism three-state table below still describes the
> other components accurately; only the blanket refusal of the generation arm is revised.

## What this establishes

Reading the source removes the last "we have not read the Text2Viz leader" excuse without changing
a score — the same outcome as the OpenSearch-SQL audit, arrived at independently. The remaining
Text2Viz gap to Step-NL2VIS (81.50 F1@3, an SFT system under a different claim) is a generation-side
and model-backbone decision, not an unread competitor file or a parser defect. `gate:all` is green
with both database suites wired, all four coverage dimensions stay above 95%, and no LLM call, no
dispatch and no money were spent.
