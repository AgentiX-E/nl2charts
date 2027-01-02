# Three calibration-to-selection arms on the per-source champion base

Round 528 promoted `source-best-calibration-zero`: per-source Platt/isotonic choice on the
exponent-0 base chose floor 0.02 and lifted the champion to chat-dev 42.34% / chat-test 40.61% /
reasoner-dev 46.71% F1@3, against a composed-pool semantic oracle of 82.27% / 79.23% / 82.67%.
Round 529 keeps that base and takes three further mechanisms from the calibration-for-ranking
literature, each on its own parallel Runner dispatch from the same commit.

## Why calibration is a ranking lever here

The round-525 selector does not read the channel logit directly: the calibrated hit probability
`p` is the selection floor and the weight of the overlap-discounted F1 gain, so the map from
channel logit to probability decides which candidates the picker admits. A map that lowers
average log-loss only on the body of the score distribution can still misprice the head that the
selector actually reaches for. The literature below is about closing exactly that gap between a
ranking score and the decision it has to underwrite.

## Literature and implementations consulted (2024–2026 scan)

| source | mechanism | what it reports | what round 529 takes |
| --- | --- | --- | --- |
| Sato, *Calibrating the Predictions for Top-N Recommendations*, RecSys 2024 (arXiv:2408.11596) | group the top-N items by predicted rank and fit one calibrator per rank group with rank-discount weights; defines ECE@N / RDECE@N | a model can be calibrated overall and miscalibrated at the top of the ranking in the opposite direction; rank-band calibrators (about five groups) reduce ECE@N without touching the ranking order | arm 3: rank bands `top1` / `top2` / `top3` / `rest` with their own Platt maps |
| Kull, Silva Filho and Flach, *Beta calibration*, AISTATS 2017 (reference implementation `betacal`, `github.com/betacal/python`) | three-parameter logistic on `ln(s)` and `-ln(1 - s)`; contains Platt at `a = b` and the identity at `a = b = 1, c = 0` | beta beats Platt on naive Bayes and AdaBoost and is less data-hungry than isotonic | arm 1: beta offered as a third candidate in the per-source choice |
| Manokhin and Grønhaug, *Classifier Calibration at Scale*, arXiv:2601.19944 (code `github.com/valeman/classifier_calibration`) | benchmark of isotonic, Platt, beta, Venn-Abers and Pearsonify over 21 classifiers on TabArena | Venn-Abers -14.17% and beta -13.7% mean log-loss; beta improves the most instances (67.1%); Platt and isotonic can degrade strong models | arm 1: keep the per-source chooser, add beta |
| Partially Pooled Beta Calibration (PPBC) | each group's map is a shared beta map plus an anisotropic Gaussian deviation, MAP by damped Newton | -5.74% / -6.28% mean group smooth ECE and -6.13% / -8.35% worst-group ECE without losing overall log-loss; separate per-group calibrators degrade 28.69% at 10% calibration data | arm 2: shrink each source map toward the global map |
| Lavi, Shapira and Rappoport, *Clustered Calibration*, arXiv:2510.19328 | soft mixture of cluster-specific parametric calibrators with L2 shrinkage toward the global map, `lambda` tuned on the calibration set | cluster-level log-loss gains at preserved AUC / accuracy; log-loss and Brier rank calibrators more reliably than fixed-bin ECE | arm 2: `lambda` grid chosen on out-of-fold log-loss, log-loss not ECE as the selector |
| Kei et al., *Hierarchical Calibration via Graph Regularization*, arXiv:2612.17083 | group calibrators on a hierarchical graph with anchored piecewise logistic maps, graph-regularised shrinkage | largest gains on sparse groups; isotonic unstable on sparse groups | arm 2: partial pooling for the sparse sources |
| Zhuang, Ma, Petri and Lin, *Beyond Ranking: Are Decision Models Calibrated Relevance Scorers?*, arXiv:2611.11480 | two-parameter Platt calibration of decision-model relevance probabilities, then a per-query cutoff by expected F1 `2 * sum(p_i) / (k + sum(p_i))` | Platt on 2,257 DL19 pairs transfers to DL21 (Brier 0.213 -> 0.147, log-loss 1.315 -> 0.478); expected-F1 cut-off needs no threshold parameter and beats fixed top-10 | arm 1/2/3 keep the channel floor grid but read calibrated probabilities the same way; the expected-F1 cut-off is recorded as a future arm |
| Berta, Holzmüller, Bach and Jordan, *CalArena*, arXiv:2605.30188 | 20 binary and 20 multiclass calibrators on hundreds of (dataset, model) pairs | beta, isotonic, Platt, spline and Venn-Abers ranked side by side at scale | arm 1; spline and Venn-Abers are recorded as future arms (Venn-Abers needs a per-point interval construction) |
| Gupta and Ramdas, *Online Platt Scaling with Calibeating*, ICML 2023 (arXiv:2305.00070) | online logistic calibration with calibeating and an extension to beta scaling | strong when the best static Platt map is itself miscalibrated | future arm: online drift-adaptive per-source maps |

The scan did not find a public benchmark of calibrator ensembles on relevance scores, nor an
expected-F1 top-k rule built on an ensemble; both gaps are recorded rather than assumed.

## The three arms

All arms keep the composed 120-candidate pool, the chat-dev out-of-fold fit (folds 5, resamples
10000, seed 20270101), the four channel rosters, the round-507 dev gate, the champion base
`overlapExponent: 0`, the floor grid `[0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]` fitted on
chat-dev out-of-fold `full`, and the per-source `'best'` maps except where an arm replaces them:

1. **`source-beta-calibration-zero`** — `sourceCalibration: 'best-beta'`: per source with at
   least `SOURCE_CALIBRATION_MIN_ROWS = 200` rows and both classes, fit Platt, isotonic and beta,
   keep the lowest out-of-fold log-loss (ties keep Platt, then isotonic). `fitBeta` fits
   `sigmoid(a * ln(s) - b * ln(1 - s) + c)` on `s = sigmoid(raw)` with the shared IRLS; if either
   fitted slope is negative the map is not monotone and the source keeps its Platt map. `calibrate`
   evaluates the beta map in log space (`ln s = -softplus(-raw)`, `-ln(1 - s) = softplus(raw)`), so
   extreme logits stay finite. The calibrator JSON gains the `beta` kind
   (`scoreSlope`, `complementSlope`, `intercept`).
2. **`source-shrink-calibration-zero`** — `sourceCalibration: 'shrunk'`: for each qualifying
   source the Platt map is fitted as before and then shrunk toward the global Platt map on slope
   and intercept with weight `w_s = n_s / (n_s + lambda)`; `lambda` is chosen from
   `SOURCE_SHRINK_LAMBDAS = [0, 50, 200, 800]` by the out-of-fold log-loss over the rows whose
   source has a map (ties keep the larger `lambda`). `lambda = 0` reproduces the independent
   per-source Platt maps, so the grid nests the round-527 mechanism. The fitted policy records
   `sourceShrinkLambda` and the fit report logs it.
3. **`rank-band-calibration-zero`** — `sourceCalibration: 'best'` plus
   `rankBandCalibration: true`: `rankBandOf(rank)` maps the raw-score rank of a candidate inside
   its question to `top1`, `top2`, `top3` or `rest`; each band with at least
   `RANK_BAND_CALIBRATION_MIN_ROWS = 200` rows and both classes gets a Platt map on the
   out-of-fold scores. `ChannelPolicy.rankBandCalibrators` is consulted before the joint
   source-by-template, template and source maps; every missing band, and every candidate at
   freeze time when the field is absent, keeps the existing fallback chain. `applyChannelPolicy`
   ranks the entries it receives (one question's candidate pool in every replay) by the raw
   channel score of the frozen weights, ties by candidate id.

## Traffic control and backoff per arm

Each arm's dispatch keeps the round-527 retry and pacing envelope: 10 attempts on 429 / 5xx,
2000 ms exponential backoff, jitter 0.5, 60 s per-wait cap, 600 ms minimum spacing
(`embedding_interval_ms`) and a 15 s adaptive spacing ceiling after a 429, with a per-arm
concurrency group and artifact `nvbench2-gvs-zhipu-composed-channel-<arm>`.

## Gates and selection

Every arm is judged against the round-528 champion (chat-dev 42.34% / chat-test 40.61% /
reasoner-dev 46.71% F1@3):

- dev gate: the round-507 bar unchanged (chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp,
  paired 95% CI lower > 0, exact McNemar p < 0.05, more wins than losses);
- promotion: reasoner-dev F1@3 > 46.71% and chat-dev OOF F1@3 >= 42.04% (42.34% - 0.30pp);
- test gate: exploratory chat test >= 40.11% (40.61% - 0.50pp), 0 malformed, duplicate-field
  charts not above 3;
- cost: <= CNY 0.05 embedding per arm, zero model calls.

If several arms pass, the champion is the highest reasoner-dev F1@3 (tie: chat-dev OOF, then chat
test). A failing arm closes as a text2viz lever and the champion reading stays at 42.34% / 40.61%
/ 46.71%. Pre-registration is §29 of `docs/design/nvbench2-gvs-preregistration.md`.

## Registered readings (three parallel Runner dispatches, head `b70ac703`)

| arm | run (duration) | chat-dev OOF | reasoner-dev | chat test | outcome |
| --- | --- | ---: | ---: | ---: | --- |
| `source-beta-calibration-zero` | `53225707991` (333 s) | **42.48%** | **46.80%** | **40.49%** | all gates pass; floor 0.02, beta for seven sources (`model`, `add-channel`, `replace`, `aggregate`, `filter`, `coerce`, `axis`), isotonic for `swap`, Platt for `transform` and `shape` -> champion |
| `source-shrink-calibration-zero` | `53225725731` (380 s) | 42.07% | 46.35% | 40.09% | fails promotion (46.35% <= 46.71%) -> closed as a text2viz lever |
| `rank-band-calibration-zero` | `53225735573` (291 s) | 41.98% | 45.52% | 39.97% | fails promotion (45.52% <= 46.71%) and test (39.97% < 40.11%) -> closed as a text2viz lever |

Each arm spent CNY 0.0171 embedding (18 calls / 19,107 texts / 34,225 prompt tokens, zero model
calls); round spend CNY 0.0513, cumulative paid CNY 24.6836. The champion is re-derived to
**chat-dev 42.48% / chat-test 40.49% / reasoner-dev 46.80% F1@3** (+0.14 / -0.12 / +0.09pp over
round 528) with 0 malformed, duplicate fields 76 -> 3, charts 2,213 and fallback 5 (dev `full`
fallback 5 / 10, test 5). The composed-pool semantic oracle stays 82.27% / 79.23% / 82.67%
(oracle gap 39.79 / 38.74 / 35.87pp). `source-beta-calibration-zero` is the first arm where a beta
calibrator won seven of the ten per-source choices; the shrinkage grid chose `lambda = 0` (no
shrinkage bought out-of-fold log-loss), and the rank-band maps did not beat the champion. A readback audit found that the shrink arm's
`sourceShrinkLambda` was logged and reported in the fit report but missing from the frozen channel
policy and the replay report; the readback commit carries it in `ChannelPolicy`,
`frozenChannelPolicyOf`, `foldChannelPolicyResolverOf`, `channelPolicyFromJson` and
`ReplayChannelPolicyInfo` (the archived round-529 shrink `fitted-policy.json` predates the fix and
its `fit-report.json` records lambda 0).
