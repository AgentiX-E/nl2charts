# Pairwise and hybrid weight objectives on nvBench 2.0

Round 535 promoted `query-basis-rescue` (chat-dev 44.26% / reasoner-dev 47.74% / chat test 43.07%,
0 duplicate fields, 2 fallbacks) and closed the selection-path exits. Round 536 turns to the one
untested degree of freedom left in the channel ranker: the objective the 242-column basis is fitted
with. Every arm since round 521 fits the same pointwise logistic loss over (candidate, hit) rows
and then calibrates the raw score globally and per source, with the global probability floor 0.03
cut out-of-fold. The pool semantic oracle is 82.83% against a champion F1@3 of 43.07%, so the
remaining gap is which verified candidate the ranker puts in the three slots: a within-question
ordering problem, while the pointwise loss only optimises per-candidate probability accuracy.

## What the literature says

| source | mechanism | what round 536 takes |
| --- | --- | --- |
| BandRank: Interval-Anchored ListMLE for Threshold-Transferable Pointwise Reranking, Qin et al. (Tencent PCG / HKU / Tencent CSIG), arXiv:2612.36574 (Dec 2026, ICLR 2027) | listwise ListMLE sharpens within-query order but is shift-invariant, so the global threshold origin drifts; pointwise BCE anchors the absolute scale but compresses hard negatives (36% of MultiVENT 2.0 judged samples in 0.13 +- 0.05); a dual objective (ranking term + pointwise-family anchor) beats BCE by +5.4 nDCG@5 on the same base and by +6.1pp on unjudged-pool threshold transfer (85.6% vs 79.5% tr. BA); inference-time per-query mean centering drops TREC DL tr. BA 12.4pp | fit a within-question pairwise term while keeping the absolute-scale path: the pointwise rows (hybrid) plus the existing out-of-fold per-source calibrators and refit floor that re-anchor raw scores |
| Scaling Laws for Reranking (2026) | pointwise BCE vs pairwise RankNet vs listwise ListNet over 17M-1B cross-encoders; RankNet has the best deep-reranking scaling exponent | pairwise RankNet loss in closed form, solved by the existing convex IRLS |
| Neural learning-to-rank loss survey, PLOS One (2025/2026) | RankNet pairwise logistic `log2(1 + exp(-(s_i - s_j)))`, ListOne / ListAll softmax, LambdaRank Delta-NDCG weights, LambdaLoss | pairwise logistic over positive-negative pairs inside one question, no Delta-NDCG weights (no graded labels in this corpus) |

The BandRank lesson also explains why the threshold does not break here: our pipeline already
re-fits the probability scale after the weight fit (global Platt/isotonic, per-source maps or
ensembles, veto-aware calibration, out-of-fold floor grid), so a shift-invariant pairwise term is
re-anchored before the constant floor cuts on it, and no per-query normalization is introduced
(which BandRank measures as harmful on text pools).

## Mechanism

`weightObjective: 'pointwise' | 'pairwise' | 'hybrid'` is an optional selector on the weight fit;
nothing else changes, no new feature column and no new call:

1. `pairwise` fits the RankNet logistic loss over within-question positive-negative pairs. For a
   question group, a pair (positive row `x_pos`, negative row `x_neg`) contributes
   `log(1 + exp(s_neg - s_pos))` = `softplus(d . w)` with the difference row `d = x_neg - x_pos`
   and label 0, so the same sparse Newton IRLS (non-zero row compression, upper-triangle Hessian,
   Cholesky solve, 21-step backtracking) solves it. The bias column of a difference row is 0, so
   the bias stays 0 and the ridge covers every slope. Pairs are enumerated in row order over the
   cross product and capped deterministically at `PAIRWISE_PAIRS_PER_GROUP = 128` by evenly spaced
   indices, so every fold and rerun fits the same pairs.
2. `hybrid` concatenates the pointwise rows `(x, y)` and the pairwise difference rows `(d, 0)` in
   one convex objective with equal unit weight per row: the pointwise rows anchor the absolute
   scale the floor cuts on, the pairwise rows sharpen the within-question order (BandRank's dual
   objective, instantiated as BCE + RankNet).
3. `ChannelFitOptions`, `FittedChannelPolicy` and `ChannelPolicy` carry `weightObjective`
   (`channelPolicyFromJson` validates it as `pointwise`, `pairwise` or `hybrid`; `fitChannelPolicy`
   records it only when not `pointwise`; the frozen and fold policy builders pass it through;
   `replay-gvs.ts` reports it; `fit-gvs.ts` adds the two arms and their log lines). Policies without
   the key behave byte for byte.

## Arms, gates and cost

Both arms keep the round-535 champion base on pool `complete-filter`:

1. `query-basis-pairwise` — `weightObjective: 'pairwise'`;
2. `query-basis-hybrid` — `weightObjective: 'hybrid'`.

Promotion bar: reasoner-dev F1@3 > 48.24% (champion + 0.50pp) and chat-dev OOF F1@3 >= 44.76%
(champion + 0.50pp). Test gate: chat test F1@3 >= 43.57% (champion + 0.50pp), 0 malformed,
duplicate fields <= 3. Per-arm embedding spend <= CNY 0.05, zero model calls, one frozen-workflow
dispatch. `pairwise` is expected to sharpen within-question order and may give up absolute
calibration (absorbed by the refit calibrators and floor); `hybrid` keeps the pointwise anchor and
is expected to be the more stable of the two; the direction is open and both arms are priced on
the same gates.
