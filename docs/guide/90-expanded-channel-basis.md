# Expanded channel basis on nvBench 2.0

Round 523 widens the round-522 52-feature channel basis to 165 features by appending 9 source
indicators and 104 fixed quadratic interaction terms (the round-522 24 terms keep their names and
order). The fit, calibration, rosters, gates and workflow input are unchanged; only the basis the
logistic model reads changes. The registered reading lives in
`docs/design/nvbench2-gvs-preregistration.md` §23.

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
165-feature `CHANNEL_BASIS_FEATURES` basis:

1. the 27 round-521 channel features, unchanged;
2. `modelAuthored`: 1 when `candidate.source === 'model'`, else 0;
3. 9 source indicators: `sourceAddChannel`, `sourceReplace`, `sourceSwap`, `sourceMirror`,
   `sourceAggregate`, `sourceTransform`, `sourceFilter`, `sourceCoerce`, `sourceAxis` — exactly one
   is 1 for a non-model candidate, all nine are 0 when no source is supplied or the source is
   `model`;
4. 128 quadratic terms (`CHANNEL_INTERACTIONS`): the round-522 24 first (same names and order),
   then 104 more products over the 27 features and `modelAuthored`, appended in the
   |standardized coefficient| order of the full 406-term quadratic logistic fitted on chat-dev wide
   pool before any test read.

`channelDesignOf` packs bias + 165 features into a 166-weight vector; `channelWeightsOf` enforces
the 166 width; `channelRawScoreOf` sums the basis; the IRLS fit (ridge 1e-3, 50 iterations,
tolerance 1e-8), the Platt/isotonic choice and the four rosters are the round-521 code unchanged.

## Compatibility

A policy written in round 521 or 522 (bias + 27 channel features + optionally `modelAuthored` and
the 24 interactions) omits every new key, loads with those weights at 0 and scores byte-identically.
`channelWeightsFromJson` still requires the bias and the 27 channel features and accepts any later
key as an optional finite number. `fit-gvs.ts --selector channel` produces the 165-feature basis
automatically; the workflow is unchanged (`selector: channel`).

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
