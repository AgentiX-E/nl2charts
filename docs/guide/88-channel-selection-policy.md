# Channel-level selection policy on nvBench 2.0

Round 521 adds a selection signal that looks at each candidate's channels against the question
and the schema instead of pricing whole edit families. The round-520 refit closed
`wide-pool-refit` with every new source family carrying a negative weight (`sourceAxis -1.26`,
`sourceAggregate -0.71`, `sourceTransform -2.08`): a source indicator cannot tell a hit from a
miss when golds are near-variant families that differ on one channel. Round 521 replaces that
lens with 27 pure channel-level features in `eval/nvbench2/core/channel.ts` (never a gold, no
network, no clock), fitted by the same IRLS as the base policy, and adds a calibrated rerank of
the model's own reply (`modelOrder: 'score'`) so fourth-and-later charts can enter the top three.

## The 27 channel features

Every feature is in [0, 1], computed from `(chart, schema, grounding, question)` and packed after
the bias into a 28-weight logistic vector:

| group | features | definition |
| --- | --- | --- |
| direction | `xBeforeY`, `rectXBeforeY` | both x and y name schema columns and x's column index is lower (0.5 when incomparable); `rectXBeforeY` restricts that to `rect` marks |
| direction | `questionOrderAgrees` | the x field's normalized phrase occurs before the y field's (0.5 when either is absent from the question) |
| date | `xDate`, `yDate` | the channel's field is `temporal` or its name matches `date|time|year|month|day` |
| type pairing | `xQuant`, `yQuant`, `xCat`, `yCat` | the declared field type on x/y |
| identity | `xId`, `yId`, `bothId` | a field name ends in `_id` / `Id`; both channels carry one |
| mentions | `namedShare`, `strongShare`, `unmentionedShare` | share of fielded channels with mention score >= 0.5 / >= 0.8 / == 0 |
| mentions | `maxMentionUsed` | the highest-scoring mentioned field is encoded on some channel |
| mentions | `topQuantPlaced`, `topCatPlaced` | the top mentioned quantitative field sits on y (or y is a count aggregate); the top category field sits on x or color (0.5 when absent) |
| cues | `markCue`, `aggMatch`, `binCue`, `groupCue`, `filterCue` | one feature per cue family; absent cue is neutral 0.5, a bin present without a bin cue or a filter present without a filter cue is 0 |
| conflict | `literalMismatch` | a filter `oneOf` holds numeric strings only (`"9"`) and no numeric literal |
| conflict | `typeViolation` | share of present channels violating type: theta/size non-quantitative, color non-categorical, x aggregated |
| shape | `fieldCountNorm`, `colorCountOnRect` | `min(1, fielded channels / 3)`; a `rect` with `color: {aggregate: "count"}` |

`channelPolicyFromJson` validates a frozen policy (all 28 weights, calibrator, roster flags,
drop sources, gold prior) and refuses malformed input before any replay. `replay-gvs.ts` accepts
`--channel-policy <path>` and `fit-gvs.ts` accepts `--selector base|channel` (default `base`, the
round-505 to 520 path byte for byte) with `--pool legacy|wide`; `nvbench2-gvs.yml` gains a
`selector` input (`base` default) and passes `--selector "$SELECTOR"`.

## The four rosters and the gate-aware choice

Before the exploratory chat-test read, `fit-gvs.ts --selector channel` prices four rosters on the
dev arms (chat-dev out-of-fold with per-fold weights; reasoner-dev with the final frozen weights):

| roster | preserveModelOrder | modelOrder | dropSources |
| --- | --- | --- | --- |
| `full` | false | origin | none |
| `preserve` | true | origin | none |
| `preserve-score` | true | score | none |
| `model-rerank` | true | score | every non-model source |

`chooseChannelRoster` keeps the highest mean dev delta **among the rosters that clear the
pre-registered dev gate** (chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI
lower > 0, exact McNemar p < 0.05, more wins than losses), falling back to the highest mean delta
overall when none clears. This amendment was recorded in the pre-registration before dispatch:
on the offline lexical validation `model-rerank` had the highest mean (+3.22pp) but only 3-vs-2
and 4-vs-2 discordant questions (p = 1.0 / 0.69), while `preserve-score` read +3.13 / +3.14pp
with 16-vs-2 and 25-vs-2 discordant (p = 0.0013 / 5.6e-6).

## Cost and tests

Channel scoring is pure: fitting and replaying spend zero model tokens; the only paid part of a
`zhipu` dispatch is the same 8-call embedding grounding as round 520 (<= CNY 0.05 ceiling).
Tests: `test/nvbench2-channel.test.ts` (22 tests: exact 27-feature snapshots for bar, rect, year
date and count-y charts; cue families; type and literal conflicts; empty encoding; design and
score arithmetic; policy JSON round-trip and malformed refusals; 3-fold and 5-fold fitting;
`modelOrder: score` selection), plus channel sections in `test/nvbench2-policy.test.ts`,
`test/nvbench2-replay-gvs.test.ts` (`--channel-policy` CLI end to end),
`test/nvbench2-fit-gvs.test.ts` (training rows, rosters, gate-aware choice, CLI end to end) and
`test/nvbench2-gvs-workflow.test.ts` (selector input and artifact/concurrency names). Channel and
fit modules are at 100% lines/statements/functions with branches at the eval target.


## The registered Runner reading

Run `53126167745` (head `d8dc89c5`, `embedding: zhipu`, `pool: wide`, `selector: channel`, folds 5,
resamples 10000, seed 20270101) finished in 81 s with embedding spend 10 calls / 10,619 texts /
34,225 tokens / CNY 0.0171 against the CNY 0.05 ceiling. The fit read 24,794 rows / 1,735
positives; isotonic won calibration (OOF log-loss 0.2185 vs Platt 0.2208); gold prior 3. The
channel weights put their largest positive values on `rectXBeforeY` +2.204, `maxMentionUsed`
+1.543, `filterCue` +1.079 and `namedShare` +0.678, with `literalMismatch` -2.435,
`fieldCountNorm` -2.033 and `yDate` -1.408 on the negative side.

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 22.68 (-9.28pp, CI [-11.66, -7.00], p 2.8e-14, 144/42) | 35.26 -> 22.51 (-12.76pp, CI [-15.14, -10.38], p 2.5e-17, 150/37) | -11.02pp |
| `preserve` | 31.96 -> 32.29 (+0.33pp, CI [-0.19, 0.90], p 2.4e-4, 0/13) | 35.26 -> 35.33 (+0.07pp, CI [-0.77, 0.95], p 7.6e-6, 0/18) | +0.20pp |
| `preserve-score` | 31.96 -> 35.21 (+3.25pp, CI [2.33, 4.23], p 3.1e-5, 0/16) | 35.26 -> 38.18 (+2.92pp, CI [1.80, 4.07], p 4.8e-7, 0/22) | **+3.08pp** |
| `model-rerank` | 31.96 -> 35.42 (+3.46pp, CI [2.68, 4.33], p 0.25, 0/3) | 35.26 -> 38.36 (+3.10pp, CI [2.32, 3.91], p 0.125, 0/4) | +3.28pp |

`model-rerank` has the highest mean delta but only 3 and 4 discordant wins, so the gate-aware
`chooseChannelRoster` freezes `preserve-score`. Exploratory chat test: 33.02 -> 34.08 (+1.06pp,
CI [0.48, 1.70], p 7.6e-6, 0/18), 0 malformed, duplicate fields 33 -> 9 (chat dev) and 76 -> 14
(test); semantic-tier wide-pool oracle 555/750 (74.00%) / 551/750 (73.47%) / 522/750 (69.51%).
Every gate clause passes: the channel policy becomes the candidate selector and the champion
reading is re-derived to chat-dev 35.21% / chat-test 34.08% / reasoner-dev 38.18% F1@3.
