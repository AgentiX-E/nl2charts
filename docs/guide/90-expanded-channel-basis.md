# Expanded channel basis and composed candidate pool on nvBench 2.0

Round 523 widens the round-522 52-feature channel basis to 165 features by appending 9 source
indicators and 104 fixed quadratic interaction terms (the round-522 24 terms keep their names and
order). Round 524 adds the composed candidate pool: a 120-candidate, template-gated second edit
wave over the wide pool, the `shape` source indicator and a 166-feature basis (167 weights). The
fit, calibration, rosters, gates and workflow inputs stay unchanged. The registered readings live
in `docs/design/nvbench2-gvs-preregistration.md` §23 (round 523) and §24 (round 524).

## Why the basis grows again

The round-522 champion still misses on three zero-call bands (lexical grounding, wide pool, 5
folds): chat-dev hit 446 (59.5%), ranked 107 (14.3%, perfect-swap ceiling +4.80pp), missing 197
(26.3%); reasoner-dev hit 461 (61.5%), ranked 90 (12.0%, +4.40pp), missing 199 (26.5%); chat test
hit 414 (55.1%), ranked 106 (14.1%, +4.93pp), missing 231 (30.8%). The ranked golds are mostly
edits and `axis` is the largest single source (44/107, 32/90, 45/106), while `preserve-score`
still selects almost only the reply's own charts (chat-dev chosen sources: model 1,967 / axis 54 /
swap 30 / aggregate 9 / replace 9 / coerce 1). An additive basis cannot express "an axis edit whose
aggregate matches and whose mark cue is absent"; the round-522 24 interaction terms proved that
conjunctions help, and a wider frozen set plus a per-source indicator lets the same fit express
which edit family a candidate belongs to without a hard source prior.

## The basis

`channelBasisOf(features, modelAuthored, source?)` expands a 27-key feature record into the
166-feature `CHANNEL_BASIS_FEATURES` basis:

1. the 27 round-521 channel features, unchanged;
2. `modelAuthored`: 1 when `candidate.source === 'model'`, else 0;
3. 10 source indicators: `sourceAddChannel`, `sourceReplace`, `sourceSwap`, `sourceMirror`,
   `sourceAggregate`, `sourceTransform`, `sourceFilter`, `sourceCoerce`, `sourceAxis` and (round
   524) `sourceShape` — exactly one is 1 for a non-model candidate, all ten are 0 when no source
   is supplied or the source is `model`;
4. 128 quadratic terms (`CHANNEL_INTERACTIONS`): the round-522 24 first (same names and order),
   then 104 more products over the 27 features and `modelAuthored`, appended in the
   |standardized coefficient| order of the full 406-term quadratic logistic fitted on chat-dev wide
   pool before any test read.

`channelDesignOf` packs bias + 166 features into a 167-weight vector; `channelWeightsOf` enforces
the 167 width; `channelRawScoreOf` sums the basis; the IRLS fit (ridge 1e-3, 50 iterations,
tolerance 1e-8), the Platt/isotonic choice and the four rosters are the round-521 code unchanged.

## Compatibility

A policy written in round 521 or 522 (bias + 27 channel features + optionally `modelAuthored` and
the 24 interactions) omits every new key, loads with those weights at 0 and scores byte-identically.
`channelWeightsFromJson` still requires the bias and the 27 channel features and accepts any later
key as an optional finite number. `fit-gvs.ts --selector channel` produces the 166-feature basis
automatically; a round-521–523 policy loads `sourceShape` at 0 and scores byte-identically.

## Design-time numbers (offline lexical grounding, not the registered reading)

| basis | chat-dev OOF | reasoner-dev |
| --- | ---: | ---: |
| 28 features | 35.39% | 38.52% |
| 28 + 9 source indicators | 35.43% | 38.87% |
| 28 + 24 interactions | 36.03% | 38.93% |
| 28 + 24 + source | 36.31% | 39.73% |
| 28 + 64 + source | 36.71% | 40.27% |
| 28 + 128 + source | **36.82%** | **40.64%** |
| 28 + 256 + source | 36.76% | 40.83% |
| 28 + 128, no source | 36.73% | 39.95% |

Standardization leaves 36.82% / 40.64% unchanged; ridge 1e-2 reads 36.81% / 40.65%. K=128 is the
chosen size because K=256 costs 3.5x the fit time for +0.19pp on reasoner-dev and -0.06pp on
chat-dev. The shipped `fit-gvs` CLI with `--embedding off --pool wide --selector channel` prices
four rosters (chat-dev OOF / reasoner-dev): `full` +6.93 / +6.36pp (mean +6.65pp, p 0.260 / 0.059),
`preserve` +1.15 / +1.58pp (mean +1.36pp), `preserve-score` +4.86 / +5.38pp (mean **+5.12pp**,
p 2.44e-4 / 1.45e-4), `model-rerank` +4.30 / +4.05pp (mean +4.18pp, p 0.25 / 0.375); only
`preserve-score` clears the dev gate, and the lexical exploratory chat test reads 33.02 -> 34.51
(+1.50pp, CI [0.92, 2.13], p 4.88e-4, 0/12), 0 malformed, duplicate fields 76 -> 14.

## The composed candidate pool (round 524)

`core/template.ts` encodes the corpus's five chart-grammar templates (`arc`, `rect`, `boxplot`,
`point`, `xy`; all 2,321 dev golds fit one, 0/2,321 violate the rules).
`core/pool-composed.ts` adds `enumerateComposedPool`, a superset of the wide pool capped at 120
candidates: the template-gated wide pool comes first (model charts always kept), then six fixed
families apply a second edit wave to every wide candidate — `add-colour`, `aggregate`, `add-size`,
`mark`, `drop-colour`, `reshape` — with slots dealt round-robin across families so no family can
starve another. Every generated chart must pass `isTemplateChart`; signatures deduplicate.
`mark`, `drop-colour` and `reshape` carry the new `shape` source; colour/size additions keep
`add-channel` and aggregate rewrites keep `aggregate`. `fit-gvs.ts` and `replay-gvs.ts` accept
`--pool composed`; the dispatch workflow offers it as a pool choice.

Design-time lexical validation (`fit-gvs --embedding off --pool composed --selector channel`):
54,350 rows / 2,097 positives, Platt OOF log-loss 0.0948 vs isotonic 0.0977, 167 weights;
`full` 31.96 -> 38.81 (+6.85pp, CI [5.16, 8.59], p 0.0061) and 35.26 -> 42.80 (+7.53pp, CI [5.82,
9.29], p 1.1e-6), mean +7.19pp; `preserve-score` 36.64% / 41.57% (+4.68 / +6.31pp), mean +5.49pp;
`preserve` +1.70pp; `model-rerank` +4.20pp. `full` clears every dev-gate clause and is frozen, and
the lexical exploratory chat test reads 33.02 -> 38.35 (+5.33pp, CI [3.69, 6.90], p 3.6e-12, 14/79),
composed-pool oracle 79.63%, 0 malformed, duplicate fields 76 -> 3.

### Round 524 registered Runner reading

Run `53143305251` (head `147bf891`, `embedding: zhipu`, `pool: composed`, `selector: channel`,
folds 5, resamples 10000, seed 20270101) finished in 288 s with embedding spend 10 calls / 10,619
texts / 34,225 tokens / CNY 0.0171. Fit: 55,227 rows / 2,097 positives, Platt chosen (OOF
log-loss 0.0935 vs isotonic 0.0971), gold prior 3, 167 weights frozen.

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 38.15 (+6.19pp, CI [4.40, 7.99], p 0.00731, 34/61) | 35.26 -> 40.97 (+5.71pp, CI [4.00, 7.46], p 2.24e-5, 19/56) | **+5.95pp** |
| `preserve` | 31.96 -> 33.25 (+1.29pp, CI [0.66, 1.98], p 1.53e-5, 0/17) | 35.26 -> 37.35 (+2.09pp, CI [1.23, 2.97], p 9.31e-10, 0/31) | +1.69pp |
| `preserve-score` | 31.96 -> 36.83 (+4.87pp, CI [3.81, 5.98], p 2.10e-5, 1/20) | 35.26 -> 41.14 (+5.88pp, CI [4.65, 7.14], p 1.16e-10, 0/34) | +5.37pp |
| `model-rerank` | 31.96 -> 36.12 (+4.16pp, CI [3.25, 5.16], p 0.625, 1/3) | 35.26 -> 39.36 (+4.10pp, CI [3.15, 5.08], p 0.125, 0/4) | +4.13pp |

`full` clears every dev-gate clause (chat-dev OOF delta +6.19pp >= 0; reasoner-dev delta +5.71pp
>= +2.0pp, CI lower +4.00pp > 0, p 2.24e-5 < 0.05, 56 wins vs 19 losses), so
`chooseChannelRoster` freezes `full`. The promotion gate holds (reasoner-dev 40.97% > 40.45%,
chat-dev OOF 38.15% >= 36.30%) and the exploratory chat test reads 33.02 -> 36.75 (+3.73pp, CI
[1.99, 5.46], p 2.02e-6, 30/80, fallback 2), 0 malformed, duplicate fields 76 -> 3, charts 2,124
-> 1,680. The composed-pool semantic oracle rises to 82.27% / 82.67% / 79.23% (617/750, 620/750,
595/751). The champion reading is re-derived to **chat-dev 38.15% / chat-test 36.75% /
reasoner-dev 40.97% F1@3**; no lever is closed (36, text2viz 11/36). Spend CNY 0.0171;
cumulative paid CNY 24.44.

## The round 523 registered Runner reading

Run `53135784348` (head `04ff4692`, `embedding: zhipu`, `pool: wide`, `selector: channel`, folds 5,
resamples 10000, seed 20270101) finished in 178 s with embedding spend 10 calls / 10,619 texts /
34,225 tokens / CNY 0.0171 against the CNY 0.05 ceiling. The fit read 24,793 rows / 1,735
positives, chose Platt calibration (OOF log-loss 0.1485 vs isotonic 0.1516), gold prior 3, and
froze all 166 weights. The largest fitted terms are `binCueSq` -23.39,
`xBeforeY_rectXBeforeY` -18.46, `rectXBeforeYSq` -15.75, `rectXBeforeY_xDate` -14.62,
`bothId_binCue` +13.92, `yCat_colorCountOnRect` +13.25, `yQuant_colorCountOnRect` +13.22,
`questionOrderAgrees_bothId` -12.45, `binCue_fieldCountNorm` +11.92,
`literalMismatch_colorCountOnRect` -11.43, `rectXBeforeY` +10.54, `fieldCountNormSq` -9.84.

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 38.18 (+6.22pp, CI [4.43, 8.01], p 0.820, 40/37) | 35.26 -> 40.31 (+5.05pp, CI [3.33, 6.81], p 0.504, 31/25) | +5.64pp |
| `preserve` | 31.96 -> 32.99 (+1.03pp, CI [0.50, 1.58], p 0.00391, 9/0) | 35.26 -> 36.61 (+1.35pp, CI [0.56, 2.15], p 4.88e-4, 12/0) | +1.19pp |
| `preserve-score` | 31.96 -> 36.60 (+4.64pp, CI [3.60, 5.72], p 0.0225, 11/2) | 35.26 -> 40.45 (+5.19pp, CI [3.98, 6.42], p 3.05e-5, 16/0) | **+4.91pp** |
| `model-rerank` | 31.96 -> 36.16 (+4.20pp, CI [3.27, 5.21], p 1.0, 3/2) | 35.26 -> 39.36 (+4.10pp, CI [3.15, 5.08], p 0.125, 4/0) | +4.15pp |

`preserve-score` is the only roster clearing the dev gate (chat OOF +4.64pp >= 0; reasoner
+5.19pp >= +2.0pp, CI lower +3.98pp > 0, p 3.05e-5 < 0.05, 16 wins vs 0 losses), so
`chooseChannelRoster` freezes it. The promotion gate holds (reasoner-dev 40.45% > 38.71%, chat-dev
OOF 36.60% >= 35.52%) and the exploratory chat test reads 33.02 -> 34.46 (+1.45pp, CI [0.84,
2.08], p 1.22e-4, discordant 0/14, fallback 7), 0 malformed, duplicate fields 76 -> 14, charts
2,124 -> 2,117. The champion reading is re-derived to **chat-dev 36.60% / chat-test 34.46% /
reasoner-dev 40.45% F1@3**; the wide-pool semantic oracle is unchanged at 74.00% / 73.47% /
69.51%.
