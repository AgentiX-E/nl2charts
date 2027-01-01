# The wide candidate pool on nvBench 2.0

Round 519 widens the deterministic candidate pool of Generate-Verify-Select from the round-512
pool to the gold shapes the corpus actually uses. The legacy pool enumerates the model's charts,
grounded replacements, swaps, mirrors, cue-gated aggregates, a time-cued `bin`, a numeric filter,
numeric-literal coercion and an axis family that only swaps a field inside a spec that already
names one. A zero-call diagnosis of the 244 chat-dev questions that pool misses found seven shape
classes it cannot reach, and a verifier bug that rejected the heat-map gold.

## The verifier bug first

`verifyChart` (`eval/nvbench2/core/verify.ts`) refused every `color: {aggregate: "count"}` as
`E_AGG_ILLEGAL`. The corpus writes that exact encoding on a rect heat map: **459 of 2,321 raw dev
golds (19.8%)**. Before the fix, 94 of 506 chat-dev oracle-hit questions and 105 of 522
reasoner-dev hit questions had every gold-matching candidate rejected by verification, and the
frozen-policy replay fell back to the model reply on 128 / 133 questions. `verifyChart` now
accepts a bare count on `y`, `theta`, `size` and `color` (never on `x`: 0 of 3,530 raw gold `x`
specs carry one) while a fielded aggregate on `color` remains illegal (0 raw gold colour fields
carry an aggregate). The fix is pinned by `test/nvbench2-verify.test.ts` (15 tests, all four
coverage dimensions 100%).

After the fix the frozen R512 preserve policy on the legacy pool reads chat-dev 31.96 -> 32.49
(+0.54pp, CI [0.11, 0.99], exact McNemar p = 0.5) and reasoner-dev 35.26 -> 35.86 (+0.60pp,
CI [0.07, 1.17], p = 0.25), with fallback 6 / 12 instead of 128 / 133. Published champion
readings (chat dev 31.96 / test 33.02, reasoner dev 34.92 / test 36.54) are unchanged.

## Seven families in `eval/nvbench2/core/pool-wide.ts`

Every family rewrites a draft the model already wrote, is deterministic and pure, and reads only
the drafts, the schema, the question's grounding and the question text. Seeding is always the
model's own drafts (never another edit), so the pool stays linear in the reply and one edit deep.
Sources reuse the existing `CANDIDATE_SOURCES` vocabulary, so the feature vector and a frozen
policy read the widened pool without a new indicator.

| family | edit | corpus evidence |
|---|---|---|
| `add-colour` | a missing colour on any mark: heat-map `color: {aggregate: "count"}` on `rect`, and up to three unused grounded category columns | 459 colour-count golds; the legacy add-channel only covers a count `bar` |
| `aggregate` | cue-free `y`/`theta` aggregates: non-count becomes `count` (field dropped), and `sum`/`mean` over the channel's quantitative field or the best grounded quantitative fallback | 1,890 dev gold aggregates, of which 1,477 count |
| `bin` | `bin: {maxbins: 10}` on quantitative or temporal `x` and `y` without a time cue, aggregate or existing bin | 96 dev gold bins (rect 33, bar 24, line 39) |
| `timeUnit` | `timeUnit: "year"` on a `year` field or a temporal `x` when the question says year(s) | 27 dev gold `timeUnit`s, all `"year"` |
| `sort` | `sort: "y"`/`"-y"` on a bar `x` with `y`, or `sort: "theta"`/`"-theta"` on an arc `color`, only when the question asks for an order | 19 dev gold sorts, all on a bar `x` or an arc colour |
| `oneOf` | a category/quantitative `oneOf` from a numeric list the question states (numeric and string literals), or a category `oneOf` from example values the question names, appended to an existing transform | 683 dev gold oneOf filters, 434 on a category column |
| `axis` | a fieldless count `y`/`theta` takes an unused column and `sum`/`mean` combinations over unused quantitative columns; a fielded `y`/`theta` swaps its field and combines with `sum`/`mean`; `x` swaps only without an aggregate | the legacy axis family skips every spec with no field and never combines a field with an aggregate |

Order is the legacy pool first (unchanged, cap `POOL_MAX = 64`), then the wide families in the
fixed order above, capped at `WIDE_POOL_MAX = 80`. Deduplication is by semantic signature, so a
wide candidate equal to a legacy one costs one slot. `replay-gvs.ts` and `fit-gvs.ts` accept
`--pool legacy|wide` (default `legacy`), in both the CLI and their exported options; the legacy
path is byte-identical to round 512.

## Zero-call readings on the frozen dev arms (750 questions each)

| quantity | chat-dev legacy | chat-dev wide | reasoner-dev legacy | reasoner-dev wide |
|---|---:|---:|---:|---:|
| pool oracle hit rate | 506 / 750 = 67.47% | **553 / 750 = 73.73%** (+6.27pp) | 522 / 750 = 69.60% | **551 / 750 = 73.47%** (+3.87pp) |
| achievable oracle F1@3 (greedy top-3, same judge) | 53.83% | **63.86%** (+10.03pp) | 55.14% | **63.73%** (+8.59pp) |
| total candidates across the split | 18,926 | 30,086 | 17,201 | 25,415 |
| mean candidates per question | 25.23 | 40.11 | 22.93 | 33.89 |
| frozen R512 preserve policy F1@3 | 31.96 -> 32.49 | 31.96 -> 32.49 (0.00pp) | 35.26 -> 35.86 | 35.26 -> 35.86 (0.00pp) |

The wider pool saturates at cap 80: chat-dev hit counts at caps 64 / 80 / 96 / 128 are
550 / 553 / 553 / 553 (73.33 / 73.73 / 73.73 / 73.73%), reasoner-dev 549 / 551 / 551 / 551
(73.20 / 73.47 / 73.47 / 73.47%). The frozen R512 policy selects the same charts from both pools
(model 1,967 / swap 68 / axis 12 on chat-dev; model 1,515 / swap 134 / axis 23 / replace 1 on
reasoner-dev) and rejects more candidates (4,598 -> 6,600 and 3,670 -> 4,856): the widened pool is
a higher ceiling, not a selector gain. No model call was bought in round 519.

## Round 520: `wide-pool-refit` dispatched and closed

Round 520 dispatched the pre-registered `wide-pool-refit` on a GitHub Runner (run `53118652660`,
`embedding: zhipu`, the new `pool: wide` workflow input, folds 5, resamples 10000, seed
20270101; embedding spend CNY 0.0171): 24,794 rows / 1,735 positives, Platt chosen (OOF log-loss
0.2067 vs isotonic 0.2574), gold prior 3, roster `preserve` chosen over `full` (-5.02pp mean).
The fitted weights price every new family negative (`sourceAxis` -1.26, `sourceAggregate` -0.71,
`sourceTransform` -2.08, `sourceReplace` -0.39). Reading: chat-dev 31.96 -> 32.48 (+0.52pp, CI
[0.11, 0.95], p 0.5), reasoner-dev 35.26 -> 35.96 (+0.70pp, CI [0.15, 1.27], p 0.25), exploratory
chat test 33.02 -> 33.67 (+0.65pp, CI [0.19, 1.19], p 0.125); 0 malformed, duplicate fields 33 -> 9
and 76 -> 14. With the semantic grounding tier the wide pool oracle reads 555/750 (74.00%) chat-dev
and 551/750 (73.47%) reasoner-dev. The pre-registered bar fails (reasoner dev +0.70pp < +2.0pp,
p = 0.25; test +0.65pp < +1.0pp), so `nvbench2-gvs-wide-pool-refit` is closed as the 36th lever
(text2viz 11/36) and the champion is unchanged; the wide pool stays as candidate-generation
infrastructure only.

## What the verifier fix does to the round-514 feedback probe

Re-running `feedback-probe.ts` on the same frozen arms with the fixed verifier reads chat-dev
`hard` 139 (was 497), `anyHard` 27 hits / 77 misses (10.27pp, was 106 / 108), `allHard` 0 / 15
(2.00pp), `anyCode` 307 / 293 (39.07pp), deterministic repair 4 / 283 (0.53pp), invisible misses
64 (8.53pp); reasoner-dev `hard` 73 (was 428), `anyHard` 12 / 44 (5.87pp, was 103 / 74),
`allHard` 0 / 15 (2.00pp), `anyCode` 257 / 194 (25.87pp), deterministic repair 5 / 178 (0.67pp),
invisible misses 118 (15.73pp). The `nvagent-validator-feedback` candidate was already closed in
round 515 on its repair arm's measured failure, so the corrected probe turns no candidate back on;
guides 83 and 84 carry notes pointing from the historical round-514 table to these numbers.
