# Graded veto, veto-ensemble-aware calibration and a fitted ensemble margin

Round 531 closed its three arms against the 46.90% promotion bar: `veto-all-ungrounded-zero`
showed that vetoing every ungrounded warning code over-filters the pool (floor 0.12, 91 fallback
charts, 33 duplicate fields), while `veto-ensemble-zero` (46.86% reasoner-dev, 40.56% chat test)
and `veto-aware-calibration-zero` (46.80%, 40.59%) each landed a few tenths of a point under the
bar while posting the highest chat-test reads so far. Round 532 keeps the champion base
(`veto-agg-ungrounded-zero`: 42.67% / 40.54% / 46.90% F1@3) and asks whether the gate should be
graded rather than binary, whether the two near-misses compose, and what hedge width the per-source
ensemble should use.

## What the literature says

| source | mechanism | what it reports | what round 532 takes |
| --- | --- | --- | --- |
| *When to Answer and When to Defer: A Decision Framework for Reliable Code Predictions*, arXiv:2605.19369 | weighted logistic scaling upweights incorrect predictions; abstention is reframed as a calibrated decision, not a fixed threshold | weighted Platt yields the lowest ECE and Brier among Platt/isotonic baselines and lifts selective accuracy at 80% coverage | a penalty on suspect carriers in the selection score is a soft version of the gate, between no gate and a hard veto |
| Guo, Tao, Luo, Dong and Xu, *Sample Margin-Aware Recalibration of Temperature Scaling* (SMART), ICML 2026, arXiv:2506.23492 | learns a sample-wise margin-to-temperature map from the logit margin; Charbonnier-SoftECE instead of NLL | NLL minimization can worsen calibration; margin is a direct hardness signal | graded rather than binary treatment of evidence codes, and pricing the hedge width on a proper scoring rule instead of a tuning constant |
| Srivastava and Kassetty, *Abstention Spends Its Budget on Local Label Variance More Than on Novelty*, arXiv:2611.01512 | audits conformal selective prediction under scaffold shift; compares gating on interval width or ensemble variance versus ranking | gating on uncertainty signals never beats ranking by point prediction at fixed assay budget; conformalization earns its keep through calibration provenance | the gate must stay narrow (the selective `W_AGG_UNGROUNDED` slice); widening it trades ranking for coverage loss |
| Xu, Guo and Wei, *Selective Conformal Risk Control*, arXiv:2512.12844 | two-stage selective prediction; guarantees hold on the accepted subset | selective guarantees are conditional on acceptance | arm 2: calibrate on the post-gate rows while keeping the hedged ensemble |
| Tang, Zhan, Feng and Chen, *A Lightweight Calibration-Selection Policy After a Probe Fit* (ResearchSquare 2026) | 15 datasets; NLL improves under calibration while AURC can worsen | probability fit and abstention quality are not the same objective | arm 3: pick the ensemble margin by out-of-fold log-loss, then let the floor grid carry the selection-side decision |
| Manokhin and Grønhaug, *Classifier Calibration at Scale*, arXiv:2601.19944; Manokhin, PMLR v329 2026 | 21 classifiers, Venn-Abers -14.17% mean log-loss, beta -13.7%, no method dominates | no single post-hoc map wins everywhere; averaging hedges the choice | arm 3 keeps the archived ensemble and only tunes how many OOF-tied members it admits |
| Liao et al., *crBH*, arXiv:2612.43268 (ICLR 2027) | rank-calibrated Benjamini-Hochberg top-k selection | asymptotic FDR control, but short lists often select nothing | recorded as future work; a top-k guarantee cannot be priced on k = 3 without a fallback rule |

The scan again found no controlled study of graded evidence gates or of an out-of-fold-fitted
ensemble margin behind a hard verifier veto on a visualization-selection corpus; the three arms
map those gaps onto ablatable `ChannelPolicy` fields (`vetoPenalties`, `vetoAwareCalibration`,
`ensembleMargin`) that older policies load byte-identically when absent.

## The three arms

| arm | policy change | question |
| --- | --- | --- |
| `veto-graded-zero` | `vetoWarnings: ['W_AGG_UNGROUNDED']` + `vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.5 }` | does a 2x threshold on the other ungrounded codes beat both ignoring and vetoing them? |
| `veto-ensemble-aware-zero` | `sourceCalibration: 'best-ensemble'` + `vetoWarnings: ['W_AGG_UNGROUNDED']` + `vetoAwareCalibration: true` | do the two round-531 near-misses add? |
| `veto-ensemble-margin-zero` | `sourceCalibration: 'best-ensemble'` + `vetoWarnings: ['W_AGG_UNGROUNDED']` + `ensembleMargin: 'fit'` on `[0.002, 0.005, 0.01, 0.02]` | does pricing the hedge width on OOF log-loss beat the hard-coded 0.005 nats? |

## Gates and cost

Promotion: reasoner-dev F1@3 > 46.90% and chat-dev OOF >= 42.37%. Test: chat test >= 40.04%, 0
malformed, duplicate fields <= 3. Per-arm embedding <= CNY 0.05, zero model calls. The four
policy/channel/fit/replay files must keep 100% line, branch, function and statement coverage.

## Registered readings (round 532)

Three parallel Runner dispatches from head `34c2adfa` (commit `57d62f00`) all succeeded at CNY
0.0171 each (18 embedding calls / 19,107 texts / 34,225 tokens, zero model calls); round 532 spend
is CNY 0.0513 and cumulative paid CNY 24.8375.

| arm | run (duration) | floor | chat-dev OOF | reasoner-dev | chat test | duplicates | verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `veto-graded-zero` | `53254738768` (390 s) | 0.02 | 41.83% | 45.32% | 39.32% | 3 | closed (promotion and test miss) |
| `veto-ensemble-aware-zero` | `53254754397` (312 s) | 0.02 | 42.47% | 46.91% | 40.56% | 3 | **promoted to champion** |
| `veto-ensemble-margin-zero` | `53254763378` (331 s) | 0.02 | 42.28% | 46.66% | 40.72% | 3 | closed (reasoner-dev 0.24pp short; highest chat test so far) |

The champion is now `veto-ensemble-aware-zero`: chat-dev 42.47% / chat-test 40.56% / reasoner-dev
46.91% F1@3 (previous `veto-agg-ungrounded-zero` 42.67% / 40.54% / 46.90%, oracle 82.27% / 79.23% /
82.67%, oracle gap 39.80 / 38.67 / 35.76pp), and closed levers move 48 -> 50 (text2viz 25/50).
What the three readings settled:

- **The other two ungrounded codes are not selective signals in any strength.** Halving the
  selection probability of `W_UNGROUNDED` and `W_FILTER_UNGROUNDED` carriers costs 0.84pp
  chat-dev and 1.58pp reasoner-dev against the round-530 champion base, the same direction as
  round 531's hard veto-all; only the aggregate-ungrounded slice is selective.
- **Composing deduplicated hedged calibration with veto-aware calibration clears the gate.**
  The two round-531 near-misses (46.86% reasoner-dev from the ensemble, 46.80% from veto-aware
  calibration) add up to 46.91% with chat-dev 42.47% and chat test 40.56%, passing the promotion
  and test gates on the pre-registered thresholds; the margin over the old champion is a single
  discordant question, so it is a near-tie baseline rather than a new regime.
- **Fitting the hedge width on out-of-fold log-loss is misaligned with top-3 selection.** The
  grid picked the widest margin (0.02), which adds isotonic to `replace` and `aggregate` and
  lowers reasoner-dev to 46.66% while posting the highest chat test so far (40.72%).
