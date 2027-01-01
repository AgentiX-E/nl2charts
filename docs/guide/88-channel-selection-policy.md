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
