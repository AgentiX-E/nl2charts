# The completed candidate pool and the fourth filter wave

Round 532 promoted `veto-ensemble-aware-zero` to champion at 42.47% / 40.56% / 46.91% F1@3
(chat-dev OOF / chat test / reasoner-dev) on the round-524 composed pool, whose semantic oracle is
82.27% / 79.23% / 82.67% (oracle gap 39.80 / 38.67 / 35.76pp). The gap between the oracle and the
champion is the ranking surface; the gap between the oracle and 100% is the pool surface. Round
533 goes after the pool surface with a published zero-call diagnosis, because the round-532
mechanism conclusions show selection-side tuning is in the noise band (the champion is a 0.01pp
near-tie over the previous one) while a 133-question pool miss is not.

## What the literature says

| source | mechanism | what it reports | what round 533 takes |
| --- | --- | --- | --- |
| Ma, Tang, Meng, Yao, Cui and Jia, *Correct but Unselectable: The Hidden Interface Tax in Multi-Candidate Reasoning*, arXiv:2610.32235 | distinguishes raw oracle coverage from selectable coverage (`A_selectable_oracle`), and builds candidates with a compatibility layer (CACC) that repairs fragments, aligns answer modes and removes selector-confusing noise without retraining generator or selector | GPQA Diamond 5.6% -> 19.2% from CACC alone; on MMLU-Pro the same move raises oracle coverage but lowers final accuracy by 0.85pp | a pool candidate that is generated but never selected is worth nothing unless the selector can consume it; every new candidate must stay inside the chart grammar (`isTemplateChart`) and reuse an existing source indicator |
| PoolDPP, arXiv:2611.25003 | diversity as a size-K DPP over a finite candidate pool; greedy MAP is the deterministic selection | deterministic quality-diversity frontier gain; no LLM reranker needed | considered and deferred: nvBench 2.0 golds are near-variants, so the round-525 overlap discount that a diversity kernel resembles already lowered F1 |
| Beyond Top-k Skill Retrieval (DSR), 2026 | replaces only the last top-k cut with a DPP greedy MAP and a query-residual kernel | small retrieval gains concentrated on multi-skill queries | same reason as PoolDPP; selection-side diversity is a poor fit for a near-variant gold family |
| VegaChat, arXiv:2601.15385 | deterministic, LLM-free spec-score similarity plus rendered-chart vision score | spec score is a cheap deterministic ranking signal | confirms that a zero-call, fully deterministic candidate pool is the right place to spend this round |
| *Generating Statistical Charts with Validation-Driven LLM Workflows*, arXiv:2605.00800 | many failures are only visible after rendering or validation | validation-driven refinement helps | motivates adding deterministic candidates that satisfy the template gate rather than adding LLM calls |

The scan found no published mechanism for *unconditional channel completion* or for a
*grounding-blind filter wave* on a visualization candidate pool; the two gaps below are measured
directly on the frozen arms rather than borrowed.

## Zero-call diagnosis of the composed-pool misses

For every one of the 2,251 dev/test questions whose gold is not reached by the composed pool, the
closest pool candidate was diffed on the semantic atom set (`atomsOf`: mark, per-channel field and
aggregate, filter atoms). The misses split into three regions:

| region | chat-dev | reasoner-dev | what a generated edit can do |
| --- | ---: | ---: | --- |
| gold equals a pool candidate except `transform` | 50 of 133 | 44 of 130 | filter synthesis: comparison cues on another grounded column, `range` for "between A and B", `oneOf` from matched example values or numeric lists |
| gold adds exactly `color` or `size` on top of a pool chart | 17 | 16 | colour-any (every unused category column) and size-any (count/sum/mean on a point chart) |
| gold differs on two or more other faces | 66 | 70 | remains open; not claimed by this round |

The composed wave offers colour and size only from *grounded* columns (`rankedFields(...,
'color')`, and only quantitative unused columns for size), but the chart template accepts any
category colour and any quantitative size. Replaying the composed pool with an unconditional
third wave lifts the zero-call oracle to:

| frozen arm | composed | complete | complete-filter |
| --- | ---: | ---: | ---: |
| chat-dev (750) | 617 (82.27%) | 638 (85.07%) | 643 (85.73%) |
| reasoner-dev (750) | 620 (82.67%) | 636 (84.80%) | 639 (85.20%) |
| chat test (751) | 598 (79.63%, lexical estimate) | 613 (81.62%) | 621 (82.69%) |

(These are lexical-grounding forward estimates computed before the registered runs; the
registered replay prints the semantic-tier oracle per arm and is authoritative.)

## The two pool modes

| mode | pool | cap | what it adds |
| --- | --- | ---: | --- |
| `complete` | composed + third wave | 200 | `colour-any` and `size-any` families seeded by every composed candidate, dealt round-robin, gated by `isTemplateChart`, deduplicated by signature |
| `complete-filter` | complete + fourth wave | 260 | synthesized filters appended to and replacing each base's transform: numeric comparison cues on grounded quantitative columns, ascending `range` for "between A and B", `oneOf` from matched column example values, numeric-list `oneOf` in number and string form |

Both waves reuse existing source indicators (`add-channel` for colour and size, `filter` for
filters), so the 166-feature channel basis, the fitted weights and every frozen policy load
unchanged, and model-authored charts remain the pool prefix in their original order.

## Arms, gates and cost

Both arms keep the round-532 champion base (`veto-ensemble-aware-zero`: best-ensemble source
calibration, `vetoWarnings: ['W_AGG_UNGROUNDED']`, veto-aware calibration, ensemble margin 0.005,
`overlapExponent: 0`, probability floor refit out-of-fold on the new pool):

1. `complete` — arm `veto-ensemble-aware-zero`, pool `complete`;
2. `complete-filter` — arm `veto-ensemble-aware-zero`, pool `complete-filter`.

The promotion bar moves out of the noise band, as round 532's readback asked: reasoner-dev F1@3
> 47.41% (champion + 0.50pp) and chat-dev OOF F1@3 >= 42.97% (champion + 0.50pp). Test gate:
chat test F1@3 >= 41.06% (champion + 0.50pp), 0 malformed, duplicate fields <= 3. Per-arm
embedding spend <= CNY 0.05, zero model calls, the same single frozen-workflow dispatch, and
`pool-complete.ts`, `pool-mode.ts`, `fit-gvs.ts` and `replay-gvs.ts` at 100%
statement/branch/function/line coverage.

## Registered readings (round 533)

Both arms ran from head `c0ee6aef` (runs `53264291826` and `53264307119`, both success, 352 s and
629 s, CNY 0.0171 each, zero model calls) and both closed as text2viz levers. Champion unchanged
at `veto-ensemble-aware-zero` (chat-dev 42.47% / chat test 40.56% / reasoner-dev 46.91% F1@3);
closed levers 50 -> 52 (text2viz 27/52); round spend CNY 0.0342, cumulative CNY 24.8717.

| arm | pool | pool oracle chat-dev / reasoner-dev / chat test | chat-dev OOF | reasoner-dev | chat test | dup | verdict |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `complete` | `complete` | 85.20% / 85.07% / 81.62% (97,762 / 94,806 / 95,246 candidates) | 42.08% | 46.50% | 39.85% | 3 | closed (floor 0.02; fit 81,645 rows / 2,179 positives; Platt OOF 0.07434) |
| `complete-filter` | `complete-filter` | 86.13% / 85.60% / 82.83% (113,298 / 110,308 / 108,357) | 42.31% | 46.34% | 40.11% | 3 | closed (floor 0.02; fit 94,825 rows / 2,214 positives; Platt OOF 0.06599) |

The oracle gain did not convert into selectable coverage: top-3 selection fell by 0.39 / 0.41 /
0.71pp (`complete`) and 0.16 / 0.57 / 0.45pp (`complete-filter`) against the champion, with only
117 add-channel and 6 filter-source charts in the test output; the global Platt log-loss improved
while top-3 fell, repeating the calibration-vs-selection misalignment. See
`docs/design/nvbench2-gvs-preregistration.md` section 33 for the full readback and
`readings/533-nvbench/outcome.json` for the machine record.
