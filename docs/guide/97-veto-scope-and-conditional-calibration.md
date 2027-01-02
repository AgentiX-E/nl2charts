# Veto scope, hedged veto-ensemble and veto-aware calibration

Round 530 promoted `veto-agg-ungrounded-zero`: the selection-time veto of `W_AGG_UNGROUNDED`
lifted the beta champion to chat-dev 42.67% / chat-test 40.54% / reasoner-dev 46.90% F1@3, against
a composed-pool semantic oracle of 82.27% / 79.23% / 82.67%. Round 531 keeps that base and asks
three questions about the gate itself: how wide should the veto be, does hedged calibration stack
with it, and should the calibrator be fitted on the post-gate distribution?

## What the literature says

| source | mechanism | what it reports | what round 531 takes |
| --- | --- | --- | --- |
| Xu, Guo and Wei, *Selective Conformal Risk Control*, arXiv:2512.12844 | two-stage selective prediction: abstain on low-confidence cases, apply conformal risk control to the accepted subset | selective guarantees apply to the accepted subpopulation; the rejected cases are deferred, not scored | the gate is a decision-layer object, so calibration and confirmation should be read conditional on passing it |
| Liao, Huang, Hu, Zeng, Sun, Jia, Liao and Wei, *crBH: Conformal Top-k Selection with False Discovery Rate Control*, arXiv:2612.43268 (ICLR 2027) | projects calibration ranks onto the test rank scale and runs a Benjamini-Hochberg step-up rule with the known fraction outside top-k | asymptotic FDR control; under joint exchangeability Certified-crBH gives finite-sample control at a power cost; on short ranked lists both often select nothing | top-k selection is a multiple-decision problem; a hard gate is the zero-power-cost extreme, and a rank-calibrated FDR rule is a future arm (recorded) |
| Tang, Zhan, Feng and Chen, *A Lightweight Calibration-Selection Policy After a Probe Fit for Selective Classification on OpenML Tabular Tasks* (ResearchSquare 2026) | 15 datasets, 652 base cases, 1,304 rows with NLL and AURC; probe fit decides whether to calibrate | both calibrators improve mean NLL, yet calibration can worsen mean AURC: better probability fit does not imply better abstention | arm 3: fit the calibrators on the rows that survive the veto gate, matching the distribution the selector actually ranks |
| Manokhin and Grønhaug, *Classifier Calibration at Scale*, arXiv:2601.19944; Manokhin, PMLR v329 2026; *Small-Data Classifier Calibration Benchmark* (2026) | 21 classifiers over TabArena; Venn-Abers -14.17%, beta -13.7% mean log-loss, no method dominates; small-n: Venn-Abers and beta tied, holdout isotonic harmful | a map fitted on the full population can be systematically wrong for a filtered subpopulation; expressive maps overfit small calibration sets | arm 2 keeps beta in the ensemble; arm 3 refits every map on the surviving rows instead of reweighting the full-population map |
| Sayyed, Bastian and Restuccia, *DARTS: Distance-Aware Robust Training for Selective Classification*, CVPRF 2026 | shapes feature-space geometry so confident predictions sit far from the decision boundary | geometry-aware training improves AURC without inference overhead | recorded as out of scope: it requires training the base model, while this harness is zero-call over frozen replies |
| calibrated soft voting (classic ensemble combination) | calibrate each member, then average member probabilities | a held-out-loss tie does not identify one winning map on finite data | arm 2: arithmetic mean of OOF-tied members, now deduplicated by `sameCalibrator` |

The scan found no controlled study of ensembling calibrated relevance scores behind a hard
verifier gate; that gap stays recorded.

## The three arms

All arms keep the composed pool, the chat-dev out-of-fold fit (folds 5, resamples 10000, seed
20270101), the four channel rosters, the round-507 dev gate, `overlapExponent: 0`, the floor grid
`[0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]` and the round-530 champion base where not stated:

1. **`veto-all-ungrounded-zero`** — `sourceCalibration: 'best-beta'` and
   `vetoWarnings: ['W_UNGROUNDED', 'W_AGG_UNGROUNDED', 'W_FILTER_UNGROUNDED']` (`UNGROUNDED_VETO`):
   the round-530 gate applied to every ungrounded warning code.
2. **`veto-ensemble-zero`** — `sourceCalibration: 'best-ensemble'` and
   `vetoWarnings: ['W_AGG_UNGROUNDED']`: the hedged per-source ensemble behind the gate.
   `chooseSourceEnsemble` now skips a member structurally equal to an earlier one
   (`sameCalibrator`, exported from `core/policy.ts`), fixing the round-530 audit item where a beta
   fit falling back to Platt counted the Platt map twice.
3. **`veto-aware-calibration-zero`** — `sourceCalibration: 'best-beta'`,
   `vetoWarnings: ['W_AGG_UNGROUNDED']`, `vetoAwareCalibration: true`: every calibrator is fitted on
   the out-of-fold scores of rows whose verdict codes do not include a vetoed warning; the channel
   weights keep every row. `fitChannelPolicy` refuses the option without `vetoWarnings` and when
   the gate leaves no rows; `channelPolicyFromJson` validates the boolean and the requirement;
   frozen policies, fold resolvers (`fit-gvs.ts`) and replay reports (`replay-gvs.ts`) carry the
   flag; the fit report adds `vetoAwareCalibration` and `vetoCalibrationRows`.

Every `ChannelTrainingRow` now carries the candidate's `codes` so the fit can gate calibration
rows without changing the channel features. The arms are dispatched in parallel from the same
commit (embedding `zhipu`, pool `composed`, selector `channel`, 600 ms pacing, 10 retries with
2000 ms exponential backoff capped at 60 s and 15 s after a 429). Gates and ranking match round
530 with the bars rebased on the round-530 champion: promotion reasoner-dev > 46.90% and
chat-dev OOF >= 42.37%; test chat >= 40.04%, 0 malformed, duplicate fields <= 3; each arm at most
CNY 0.05 embedding and zero model calls. The registered readings are the three Runner dispatches
on those pinned arms.

## Registered readings (round 531)

Three parallel Runner dispatches from head `02085b46` (commit `5e347b6b`) all succeeded at CNY
0.0171 each (18 embedding calls / 19,107 texts / 34,225 tokens, zero model calls); round 531 spend
is CNY 0.0513 and cumulative paid CNY 24.7862.

| arm | run (duration) | floor | chat-dev OOF | reasoner-dev | chat test | duplicates | verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `veto-all-ungrounded-zero` | `53241368470` (332 s) | 0.12 | 38.97% | 42.55% | 35.89% | 33 | closed (promotion and test miss) |
| `veto-ensemble-zero` | `53241385416` (388 s) | 0.02 | 42.41% | 46.86% | 40.56% | 3 | closed (reasoner-dev 0.04pp short) |
| `veto-aware-calibration-zero` | `53241403056` (342 s) | 0.02 | 42.50% | 46.80% | 40.59% | 3 | closed (reasoner-dev 0.10pp short) |

The veto champion `veto-agg-ungrounded-zero` stays at chat-dev 42.67% / chat-test 40.54% /
reasoner-dev 46.90% F1@3. What the three readings settled:

- **Veto scope is a precision knob, not a breadth knob.** Extending the gate to every ungrounded
  warning (`W_UNGROUNDED`, `W_AGG_UNGROUNDED`, `W_FILTER_UNGROUNDED`) raises the fitted floor to
  0.12, drives fallback to 91 (from 5) and duplicate fields to 33 (from 3), and costs 4.0pp
  chat-dev against the champion. Only the aggregate-ungrounded slice is selective.
- **Deduplicating ensemble members matters for provenance, not for the score.** `sameCalibrator`
  removed the double-counted Platt maps (`shape` Platt + isotonic, `transform` single Platt) but the
  arm's reasoner-dev 46.86% still sits 0.04pp under 46.90% while its chat test 40.56% is the
  highest read so far.
- **Calibrating only on rows the gate keeps is a small, consistent gain on chat readings and none
  on reasoner-dev.** The 2,972 vetoed rows are excluded from every calibrator fit (52,255
  calibration rows), the OOF log-loss of both candidate maps rises, chat-dev becomes 42.50% and
  chat test 40.59%, and promotion still misses at 46.80%.
