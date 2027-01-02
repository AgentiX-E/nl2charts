# Expected-F1 cutoff, per-source calibrated ensemble and aggregate-ungrounded veto

Round 529 promoted `source-beta-calibration-zero`: per-source Platt/isotonic/beta choice on the
exponent-0 base chose floor 0.02 and lifted the champion to chat-dev 42.48% / chat-test 40.49% /
reasoner-dev 46.80% F1@3, against a composed-pool semantic oracle of 82.27% / 79.23% / 82.67%.
Round 530 keeps that beta base and moves the decision rule and the calibration choice itself:

## Why the decision rule is the next lever

With calibrated probabilities the selector still reads a constant floor: every question uses the
same 0.02 cut, while the expected F1 of a ranked list depends on how many golds the candidate pool
can be expected to hold for that question. The same literature scan that motivated round 529 was
extended in round 530:

| source | mechanism | what it reports | what round 530 takes |
| --- | --- | --- | --- |
| Zhuang, Ma, Petri and Lin, *Beyond Ranking: Are Decision Models Calibrated Relevance Scorers?*, arXiv:2611.11480 | per-query expected-F1 plug-in truncation `k* = argmax_k 2 sum_{i<=k} p_i / (k + sum_i p_i)` after Platt calibration | calibrated Jev 0.638 F1 vs tuned threshold 0.630 and fixed top-10 0.506; adding the next document helps iff its probability exceeds half the current F1; calibration lowers the mean depth | arm 1: expected-F1 truncation replacing the fixed floor |
| Lipton, Elkan and Naryanaswamy, *Optimal Thresholding of Classifiers to Maximize F1 Measure*, ECML PKDD 2014 | the F1-optimal threshold is half the maximal F1 | plug-in threshold F1/2 | arm 1: the marginal admission test `p > S / (k + S_total)` |
| Thies, Bengs, Kaufmann, Vollmer and Hüllermeier, *Calibrated Preference Learning: The Case of Label Ranking*, ICML 2026 (PMLR 306) | hierarchy of full-ranking, sub-ranking and top-k calibration; full-rank calibration does not imply top-k calibration and sub-ranking / top-k are incomparable | popular ranking models are miscalibrated with large gaps between sub-ranking and top-k metrics | arm 1 ranks the calibrated list before truncating; the top-k gap motivates re-reading the selection boundary |
| Manokhin, *When Post-Hoc Calibration Hurts: Platt Scaling and Isotonic Regression on Modern Tabular Models*, PMLR v329 2026; Manokhin and Grønhaug, arXiv:2601.19944 | 3,150 runs over 21 classifiers; isotonic +3.22% mean log-loss (improves 43.7%), Platt 49.8%, Venn-Abers -14.17%, beta 67.1% improvement rate | no calibrator dominates uniformly; strong models can be hurt by a fixed post-hoc map | arm 2: hedge across the OOF-tied per-source calibrators instead of winner-take-all |
| Kull, Silva Filho and Flach, *Beta calibration*, AISTATS 2017 | three-parameter logistic on `ln(s)` and `-ln(1 - s)` | beta beats Platt and needs less data than isotonic | arm 2 keeps beta in the per-source candidate set |
| calibrated soft voting (classic ensemble combination: calibrate each member before combining) | arithmetic mean of separately calibrated member probabilities | averaging maps that have each been fitted on the same scores hedges the winner's curse of picking one map on finite data | arm 2: mean of member probabilities (the scan found no controlled study of ensembling calibrated relevance scores, recorded as a gap) |
| Geifman and El-Yaniv, *Selective Classification for Deep Neural Networks*, NeurIPS 2017; Messoudi and Mansar, arXiv:2610.19811 | a deterministic gate before the decision separates rejection from scoring | verifier-gated rejection accepts or refuses a candidate outright | arm 3: selection-time veto of `W_AGG_UNGROUNDED` candidates |

The round-527/528 fits put `warnAggUngrounded` at -1.299 and its model interaction at -5.54 as the
strongest verifier-warning weights, but both arms missed promotion on the old base; round 530
prices the same signal as a hard selection veto on the beta champion base, which is a different
mechanism from a logit shift.

## The three arms

All arms keep the composed pool, the chat-dev out-of-fold fit (folds 5, resamples 10000, seed
20270101), the four channel rosters, the round-507 dev gate, `overlapExponent: 0`, the per-source
`'best-beta'` base (or `'best-ensemble'` for arm 2) and the floor grid
`[0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]` except where an arm replaces it:

1. **`expected-f1-cutoff-zero`** — `sourceCalibration: 'best-beta'` and
   `expectedF1Cutoff: true`: no floor grid; the selector ranks eligible candidates by calibrated
   `p` and admits the next one iff `p * (chosen.length + S_total) > S` with `S_total` the sum of
   `p` over eligible candidates and `S` over chosen ones, stopping at the first rejection or `k`.
2. **`source-ensemble-calibration-zero`** — `sourceCalibration: 'best-ensemble'`: per qualifying
   source, Platt, isotonic and beta are fitted and every candidate within
   `ENSEMBLE_LOSS_MARGIN = 0.005` nats of the best out-of-fold log-loss becomes a member; one
   member stays unwrapped, several freeze as `{ kind: 'ensemble', members }` with the mean
   probability.
3. **`veto-agg-ungrounded-zero`** — `sourceCalibration: 'best-beta'` with
   `vetoWarnings: ['W_AGG_UNGROUNDED']`: candidates carrying `W_AGG_UNGROUNDED` are dropped
   before selection, as `dropSources` are.

## Traffic control and backoff per arm

Each arm keeps the round-527 retry and pacing envelope: 10 attempts on 429 / 5xx, 2000 ms
exponential backoff, jitter 0.5, 60 s per-wait cap, 600 ms minimum spacing
(`embedding_interval_ms`) and a 15 s adaptive spacing ceiling after a 429, with a per-arm
concurrency group and artifact `nvbench2-gvs-zhipu-composed-channel-<arm>`.

## Gates and selection

Every arm is judged against the round-529 champion (chat-dev 42.48% / chat-test 40.49% /
reasoner-dev 46.80% F1@3):

- dev gate: the round-507 bar unchanged (chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp,
  paired 95% CI lower > 0, exact McNemar p < 0.05, more wins than losses);
- promotion bar: reasoner-dev F1@3 > 46.80% and chat-dev OOF >= 42.18%;
- test gate: chat test >= 39.99%, 0 malformed, duplicate fields <= 3;
- cost: embedding <= CNY 0.05 per arm, zero model calls.

An arm missing a gate closes as a text2viz lever; passing arms are ranked by reasoner-dev F1@3,
then chat-dev OOF, then chat test.

## Registered readings (three parallel Runner dispatches, head `71166130`)

| arm | run (duration) | chat-dev OOF | reasoner-dev | chat test | outcome |
| --- | --- | ---: | ---: | ---: | --- |
| `veto-agg-ungrounded-zero` | `53232651239` (376 s) | **42.67%** | **46.90%** | **40.54%** | clears every gate; floor 0.02, vetoing `W_AGG_UNGROUNDED` lifts the beta champion on all three readings -> champion |
| `source-ensemble-calibration-zero` | `53232588966` (387 s) | 42.27% | 46.66% | 40.35% | dev and test gates pass; promotion fails (46.66% <= 46.80%, 0.14pp short) -> closed as a text2viz lever |
| `expected-f1-cutoff-zero` | `53232578228` (362 s) | 41.98% | 45.79% | 39.31% | promotion and test fail -> closed as a text2viz lever |

Each arm metered CNY 0.0171 embedding (ensemble and veto: 18 calls / 19,107 texts / 34,225 tokens;
expected-F1: 10 calls / 10,619 texts / 34,225 tokens, the smaller call count from the skipped floor
grid; zero model calls); round spend CNY 0.0513, cumulative paid CNY 24.7349. The champion is
re-derived to **chat-dev 42.67% / chat-test 40.54% / reasoner-dev 46.90% F1@3** (+0.19 / +0.05 /
+0.10pp over round 529) with 0 malformed, duplicate fields 76 -> 3, charts 2,210, chosen 2,198 and
fallback 5. The composed-pool semantic oracle stays 82.27% / 79.23% / 82.67% (oracle gap 39.60 /
38.69 / 35.77pp). The per-source ensemble hedged nine sources (the beta fit fell back to Platt for
`transform`, so its members are Platt + Platt) and improved chat-dev to 42.27% but stopped 0.14pp
short of the promotion bar on reasoner-dev; the expected-F1 rule truncated the test list to 1,938
charts from 2,210 and lost on every reading, so the constant floor remains the stronger rule on
this corpus.
