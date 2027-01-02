# Valid fallback and verified rescue on nvBench 2.0

Round 534 read the highest chat-dev, reasoner-dev and chat-test numbers so far (`query-basis-zero`
44.12% / 47.81% / 43.09%, +1.65 / +0.90 / +2.52pp over the champion) and closed both arms on the
`duplicateGvs <= 3` test gate (11 and 7). Round 535 keeps the winning ranking base on the
`complete-filter` pool and goes after the two ways the pipeline leaves the verified path: the
fallback slice re-emits raw model replies that bypass the verifier's hard constraints, and a
calibrated floor that admits nothing hands the question back to the unverified reply instead of
to the best verified candidate.

## Why the duplicate gate failed

`selectPolicy` admits only `entry.verdict.ok` candidates, and `verifyChart` emits the hard code
`E_DUPLICATE_FIELD` when two channels carry the same field (0 of 2,321 dev and 2,260 test golds
repeat a field). No chosen chart can therefore repeat a field; in `replay-gvs.ts` the only slice
that emits charts without passing through verification is the fallback slice
`chosen.length === 0 ? modelCharts : chosen.map(...)`. Every arm obeys
`duplicateGvs <= selection.fallback`:

| policy | fallback questions | duplicateGvs | duplicateBaseline |
| --- | ---: | ---: | ---: |
| round-533 champion `veto-ensemble-aware-zero` (complete-filter) | 4 | 3 | 76 |
| round-534 `support-basis-zero` | 8 | 7 | 76 |
| round-534 `query-basis-zero` | 13 | 11 | 76 |

The gate failed because the fallback path leaks charts the verifier already refuses to admit, not
because the ranking preferred duplicate-field edits.

## What the literature says

| source | mechanism | what round 535 takes |
| --- | --- | --- |
| Draft-Conditioned Constrained Decoding, arXiv:2603.03305 (2026) | hard constraints applied after an unconstrained draft impose a "projection tax"; validity must hold on the final output | the fallback output is a final output and must satisfy the verifier's hard invariant |
| Good-Enough Structured Generation: A Case Study on JSON Schema (NeurIPS 2025 DL4C workshop) | validation as an external gate reaches 95% coverage against grammar-constrained decoding near 50% | keep the validator on every emitted path, including the fallback |
| Domain Knowledge Constraint Decoding (2026) | verify-and-backtrack resampling reaches 99.4% hard-constraint satisfaction | deterministic filter of hard-invalid fallback charts instead of a decode-time mask |
| HALT-RAG, arXiv:2509.07475 (2025); abstention survey, TACL 2025 | abstention is a calibrated decision with an explicit fallback policy | an abstaining floor falls back to the verified candidate set, not to the unverified reply |
| TrajSelector, EMNLP 2026 Findings | the Best-of-N bottleneck is the selector | keep the deterministic zero-call selection path and repair its exits |
| Ambiguity-aware complementary visualization on nvBench 2.0 (Journal of Electronics, 2026) | score and validate legal candidates before a budgeted coverage selection | validate before fallback, select verified candidates under the exact gain rule |

## Mechanism

1. `dedupeFallback` (selection-time policy flag): when the selector returns zero candidates, the
   fallback slice built from the model reply drops every chart whose encoding repeats a field
   across two channels (the exact predicate of `verifyChart`'s `E_DUPLICATE_FIELD`); surviving
   charts keep reply order. Since no gold repeats a field, a dropped chart is never a match, and
   `perQuestionOf` divides precision by the number of predictions in the top-k slice, so the
   filter is monotone non-decreasing in per-question F1@3 and drives `duplicateGvs` to 0.
2. `rescueVerified` (selection-time policy flag): when a policy with `probabilityFloor` returns
   zero candidates, selection is re-run once with the exact F1-gain stopping rule over verified
   candidates (admit while `q * (1 - overlap)^exponent > expected / (chosen + G)`), carrying
   `preserveModelOrder`, `modelOrder`, `dropSources`, `goldCountPrior`, `overlapExponent`,
   `vetoWarnings` and `vetoPenalties`. A question the floor abstained on receives the best
   verified candidate(s) instead of the raw model reply; if the rescue also returns nothing, the
   fallback rules apply (with `dedupeFallback` when set).
3. Policy wiring: `ChannelPolicy`, `ChannelFitOptions` and `FittedChannelPolicy` carry both
   booleans; `channelPolicyFromJson` validates them, `fitChannelPolicy` records them,
   `frozenChannelPolicyOf` and `foldChannelPolicyResolverOf` pass them into every replay,
   `replay-gvs.ts` implements and reports both, and `fit-gvs.ts` adds the two arms and log
   lines. A policy missing the flags behaves byte for byte.

## Arms, gates and cost

Both arms keep the round-534 `query-basis-zero` base (support 21 + query-relative 48 features,
best-ensemble source calibration, `vetoWarnings: ['W_AGG_UNGROUNDED']`, veto-aware calibration,
`overlapExponent: 0`, floor refit out-of-fold) on pool `complete-filter`:

1. `query-basis-dedup` — adds `dedupeFallback: true`;
2. `query-basis-rescue` — adds `dedupeFallback: true` and `rescueVerified: true`.

Promotion bar: reasoner-dev F1@3 > 47.41% (champion + 0.50pp) and chat-dev OOF F1@3 >= 42.97%
(champion + 0.50pp). Test gate: chat test F1@3 >= 41.06% (champion + 0.50pp), 0 malformed,
duplicate fields <= 3. Per-arm embedding spend <= CNY 0.05, zero model calls, one frozen-workflow
dispatch. `dedupeFallback` cannot lower any split reading; `rescueVerified` is priced without
assuming its direction.
