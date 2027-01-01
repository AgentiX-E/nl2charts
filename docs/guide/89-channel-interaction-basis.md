# Channel interaction basis on nvBench 2.0

Round 522 widens the round-521 channel policy from 27 independent features to a 52-feature basis
by appending one `modelAuthored` indicator and 24 fixed quadratic interaction terms. The fit,
calibration, rosters, gates and workflow input are unchanged; only the feature basis the logistic
model reads changes. The registered reading lives in `docs/design/nvbench2-gvs-preregistration.md`
§22.

## Why interactions

A zero-call error decomposition of the round-521 champion on the two frozen dev arms (lexical
grounding, wide pool, 5 folds) splits the questions into three bands:

| band | chat-dev | reasoner-dev | what it means |
| --- | ---: | ---: | --- |
| hit | 450 (60.0%) | 475 (63.3%) | a verified gold candidate is in the top three |
| ranked | 103 (13.7%) | 76 (10.1%) | a verified gold candidate is in the pool but not selected; a perfect swap would add +4.61pp / +3.54pp F1@3 |
| missing | 197 (26.3%) | 199 (26.5%) | the wide pool holds no candidate matching a gold |

A bounded second enumeration step (every pool candidate edited once more, cap 40) lifts the pool
oracle by +3.33pp / +2.80pp but, refit and replayed, moves chat-dev OOF by +0.03pp and reasoner-dev
by +0.14pp while tripling rows: the new candidates are indistinguishable from their siblings under
the additive basis. The residual error is therefore a bias/variance problem of the model class, not
pool breadth. The 27 features are read independently while a channel cue only means something in a
configuration (a mark cue and a rect heat map, a quantitative y with a categorical colour), and the
reply's own charts carry a prior the hard preserve rule encodes crudely. A quadratic basis lets the
same linear fit express those conjunctions, and the indicator lets calibration price the reply's
charts without the hard rule.

## The basis

`CHANNEL_FEATURES` keeps its 27 round-521 features and its output shape. `channelBasisOf(features,
modelAuthored)` expands a feature record into the 52-feature `CHANNEL_BASIS_FEATURES` basis:

- the 27 channel features, unchanged;
- `modelAuthored`: 1 when `candidate.source === 'model'`, else 0;
- 24 quadratic terms, each the product `left * right` of two channel features (a square when
  `left === right`), frozen in `CHANNEL_INTERACTIONS`:

| # | term | # | term |
| --- | --- | --- | --- |
| 1 | `topQuantPlacedSq` | 13 | `rectXBeforeYSq` |
| 2 | `rectXBeforeY_xDate` | 14 | `binCueSq` |
| 3 | `fieldCountNormSq` | 15 | `rectXBeforeY_yCat` |
| 4 | `xQuant_yCat` | 16 | `markCueSq` |
| 5 | `yCat_colorCountOnRect` | 17 | `yDate_binCue` |
| 6 | `xCat_aggMatch` | 18 | `binCue_fieldCountNorm` |
| 7 | `aggMatchSq` | 19 | `binCue_colorCountOnRect` |
| 8 | `rectXBeforeY_aggMatch` | 20 | `topCatPlaced_fieldCountNorm` |
| 9 | `topCatPlacedSq` | 21 | `yCat_aggMatch` |
| 10 | `yCat_fieldCountNorm` | 22 | `unmentionedShare_fieldCountNorm` |
| 11 | `yCat_markCue` | 23 | `colorCountOnRectSq` |
| 12 | `filterCueSq` | 24 | `rectXBeforeY_xQuant` |

The list was chosen on the dev split only: the 24 largest |standardized coefficient| interaction
terms of the full 406-term quadratic logistic fitted on the chat-dev wide pool, chosen before any
test read and frozen. `channelDesignOf` packs bias + 52 features into a 53-weight vector; the IRLS
fit, the Platt/isotonic choice and the four rosters (`full`, `preserve`, `preserve-score`,
`model-rerank`) are the round-521 code unchanged.

## Compatibility

A stored policy that omits the new weight keys (every round-521 file) loads with `modelAuthored`
and the 24 interactions at 0 and scores byte-identically. A policy written in round 522 carries all
53 weights. `fit-gvs.ts --selector channel` produces the new basis automatically; the workflow is
unchanged (`selector: channel`).

## Design-time numbers (offline lexical grounding, not the registered reading)

| basis | roster | chat-dev OOF | reasoner-dev |
| --- | --- | ---: | ---: |
| 27 features | `preserve-score` | 34.96% | 38.40% |
| 27 + `modelAuthored` | `preserve-score` | 35.39% | 38.52% |
| 27 + `modelAuthored` + 24 interactions | `preserve-score` | 36.03% | 38.90% |
| 27 + `modelAuthored` + 24 interactions | non-preserving score roster | 36.22% | 38.05% |

With the indicator the non-preserving score roster stops collapsing (chat-dev OOF 23.23% ->
35.44% on the 28-feature basis), which is why the `modelAuthored` term is part of the basis rather
than a hard preserve rule deciding alone.

## The registered Runner reading

Run `53130213126` (head `0b1f861b`, `embedding: zhipu`, `pool: wide`, `selector: channel`, folds 5,
resamples 10000, seed 20270101) finished in 75 s with embedding spend 10 calls / 10,619 texts /
34,225 tokens / CNY 0.0171 against the CNY 0.05 ceiling. The fit read 24,794 rows / 1,735
positives, chose Platt calibration (OOF log-loss 0.1748 vs isotonic 0.1804), gold prior 3, and
froze all 53 weights. The largest fitted terms are `binCueSq` -12.88, `rectXBeforeY_xDate` -10.02,
`fieldCountNormSq` -7.85 and `fieldCountNorm` +7.53, with the linear channel features still
carrying sensible signs (`rectXBeforeY` +4.92, `markCue` +5.20, `xDate` +4.96, `filterCue` +3.66,
`topQuantPlaced` +3.16); the correlated quadratic terms are large in magnitude, which is why the
fit keeps ridge 1e-3 and the frozen file stores every weight.

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 35.30 (+3.34pp, CI [1.88, 4.73], p 0.289, 33/24) | 35.26 -> 37.59 (+2.33pp, CI [0.98, 3.65], p 0.618, 20/16) | +2.83pp |
| `preserve` | 31.96 -> 32.82 (+0.86pp, CI [0.37, 1.38], p 0.00195, 10/0) | 35.26 -> 35.59 (+0.33pp, CI [-0.21, 0.93], p 0.00391, 9/0) | +0.59pp |
| `preserve-score` | 31.96 -> 35.82 (+3.86pp, CI [2.86, 4.92], p 0.0963, 13/5) | 35.26 -> 38.71 (+3.45pp, CI [2.39, 4.55], p 0.0490, 13/4) | **+3.66pp** |
| `model-rerank` | 31.96 -> 35.52 (+3.56pp, CI [2.65, 4.53], p 0.727, 3/5) | 35.26 -> 38.64 (+3.38pp, CI [2.47, 4.35], p 1.0, 4/4) | +3.47pp |

`preserve-score` is the only roster clearing the dev gate, so `chooseChannelRoster` freezes it.
The promotion gate holds (reasoner-dev 38.71% > 38.18%, chat-dev OOF 35.82% >= 34.91%) and the
exploratory chat test reads 33.02 -> 34.27 (+1.25pp, CI [0.73, 1.84], p 1.22e-4, discordant 0/14,
fallback 7), 0 malformed, duplicate fields 76 -> 14, charts 2,124 -> 2,092. The champion reading
is re-derived to **chat-dev 35.82% / chat-test 34.27% / reasoner-dev 38.71% F1@3**; the wide-pool
oracle is unchanged at 74.00% / 73.47% / 69.51%.
