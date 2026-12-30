# Multi-turn prompt arm: protocol, zero-call ceiling and pre-registration (round 464)

Round 464 settles the one multi-turn accuracy question this repository can ask without
leaving its regime: on SParC and CoSQL dev, with a fixed model and prompt pipeline, does a
bounded dialogue card beat the same pipeline asked stateless? This document freezes the
protocol, the bar, the slice and the cost ceiling before any call is made. The machine-
readable copy is `eval/prearms/multi-turn.json`; the verifier is
`eval/multi-turn-ceiling.ts` (`pnpm bench:multi-turn-ceiling`).

## 1. Frozen data

| Dataset | Split | Dialogues | Turns | Source file SHA-256 |
| --- | --- | ---: | ---: | --- |
| SParC | dev | 422 | 1,203 | `cef2fd558edb6a3824fe4528496a1966fd76a75c05a1d277f50ef6781aab07d8` |
| CoSQL | dev | 293 | 1,007 | `fd93ff8534f1fb4031b1ff52e8520c98aa8d082162599061e753b44ea26ce96d` |

The derived counts live in `eval/baseline/multi-turn-dev.json` (per dialogue: turn count and
context-dependent turn count, plus the source digest). The sources are the Yale-LILY dev
split as mirrored on Hugging Face: `aherntech/sparc` `dev.json` and `avandar2024/cosql`
`sql_state_tracking/cosql_dev.json`. Note the public cards quote 292 dialogues / 1,008 turns
for CoSQL; the frozen file has 293 / 1,007, and the digest above fixes exactly what was
measured. `pnpm bench:multi-turn-ceiling --sparc <dev.json> --cosql <cosql_dev.json>` refuses
to proceed if either file's digest or per-dialogue counts differ from the committed artifact.

## 2. Zero-call ceiling

A card can only change an answer when the utterance alone does not determine the gold
query. The operational test is a closed anaphoric/elliptical marker set:

- anaphoric pronoun or determiner: `it/its/they/them/their/theirs/this/that/these/those/he/she/him/her/his/hers/one/ones/same/such/former/latter/above/previous/both`;
- leading conjunction or ellipsis: `and/or/but/also/then/now/instead/same/only/just/not/what about/how about/what else/anything else/other`;
- contextual phrase: `of these/of those/of them/of which/among them/among these/among those/in that/in those/from that/from those/for those/for these/with it/with them/without it`.

The first turn of a dialogue is always standalone. A marked later turn is counted as
context-dependent, and `contextDependent / turns` is the ceiling on the QEX delta: it is the
share of turns a card could possibly change, assuming arm A is already perfect on every
standalone turn and arm B is perfect on every dependent one.

| Population | Turns | Context-dependent | Ceiling | Bar | Clears? |
| --- | ---: | ---: | ---: | ---: | --- |
| SParC dev | 1,203 | 538 | 44.72% | +5.00pp | yes |
| CoSQL dev | 1,007 | 290 | 28.80% | +5.00pp | yes |
| Pooled dev | 2,210 | 828 | 37.47% | +5.00pp | yes |

The **pooled dev ceiling clears the +5pp bar** (37.47pp), so the axis is not closed in
writing; the arm is registered and the next round may dispatch the staged slice below. The
ceiling is an upper bound on the paired delta, not a prediction.

## 3. Protocol

| Arm | Input | Calls |
| --- | --- | ---: |
| A (stateless) | every turn as a standalone question, no dialogue block | 1 per turn |
| B (card) | the same pipeline plus the bounded dialogue card (`renderDialogueCard`: `maxTurns` 4, `maxChars` 1200) in the `dialogue` slot | 1 per turn |

- **Same pipeline for both arms.** Both use the assembled SQL recipe so the dialogue block is
  the only difference; arm A's prompt is byte-identical to arm B's with an empty dialogue (no
  heading is added for an empty block). Absolute scores are not compared to SOTA; the primary
  endpoint is the paired delta.
- **Model.** `deepseek-chat`, temperature 0, one call per turn, no repair loop, no retries
  beyond the provider's transport policy. The embedding provider is not used.
- **Scoring.** QEX per turn: the generated SQL executes against the dataset's SQLite database
  and matches the gold query's result set (the Spider execution-match rule, via the
  repository's grader). IEX per dialogue (all turns correct) is secondary. Unjudgeable gold
  turns are excluded and reported.
- **Bar.** Pooled QEX delta `B − A ≥ +5.0pp` and exact McNemar `p < 0.05`, with neither
  dataset negative on its own delta. Anything else is `not-supported`, the slice does not
  expand, and the axis closes in writing.
- **Causal arm (C) excluded.** SParC/CoSQL have no semantic model, so the edit algebra cannot
  apply; it is measured by the deterministic conversation benchmark instead.

## 4. Seeded slice and staging

The first stage scores whole dialogues chosen by sorting each dataset's dialogue indices by
`sha256("465:<dataset>:<index>")` ascending and taking dialogues until 30 turns are reached.

| Dataset | Dialogue indices | Turns | Context-dependent |
| --- | --- | ---: | ---: |
| SParC | 241, 73, 17, 74, 332, 327, 206, 385, 412, 401 | 30 | 9 (30.00%) |
| CoSQL | 124, 90, 257, 288, 59, 14, 273 | 33 | 14 (42.42%) |
| Slice total | 17 dialogues | 63 | 23 (36.51%) |

The slice ceiling is 36.51pp, above the +5pp bar. Staged dispatch:

1. **Slice (63 turns).** Run first. Expand only if the pooled bar is cleared; otherwise stop
   and close the axis in writing.
2. **SParC full dev (1,203 turns).** Only if the slice cleared and `spent + 1.5 × projected ≤ ¥10`.
3. **CoSQL full dev (1,007 turns).** Same condition.

## 5. Cost ceiling

The token basis is measured, not invented: the `deepseek-chat` schema arm on 60 questions
(round 451) used 149,723 prompt tokens (118,656 cached) and 2,611 completion tokens, billed
at `deepseek-chat` list prices (¥2/M miss, ¥0.04/M cached, ¥8/M completion). That is
**¥0.0015 per turn per arm**. The card is capped at 1,200 characters; at 320 tokens per turn
at the miss price the overhead is **¥0.0006 per turn** on arm B only. Every projection uses
1.5× safety.

| Stage | Turns | Projected | 1.5× safety | Ceiling |
| --- | ---: | ---: | ---: | ---: |
| Slice | 63 | ¥0.2246 | ¥0.34 | **¥1.00** |
| SParC full | 1,203 | ¥4.2894 | ¥6.43 | conditional |
| CoSQL full | 1,007 | ¥3.5906 | ¥5.39 | conditional |
| Pooled full | 2,210 | ¥7.88 | ¥11.82 | **arm cap ¥10.00** |

The pooled full-dev projection at base price is ¥7.88, but its 1.5× safety projection is
¥11.82, above the ¥10 arm cap. That is why the stages are conditional: the CoSQL full stage
runs only when actual spend plus its ¥5.39 safety projection still fits under ¥10. If it
does not, the result stands at the largest stage that fit and is labelled by its population.
No stage can push total round-465 spend above **¥10.00**; nothing is dispatched in round 464.

## 6. What round 465 may do next

Round 465 implements only this protocol: a harness that loads the frozen sources (verifying
the digests), builds the seeded slice, runs arms A and B with `deepseek-chat`, scores QEX
with the execution grader, writes the per-turn artifact, and applies the bar and the staging
rule above. Its bill is measured from the provider's token counts, not estimated. If the
slice fails the bar, the axis closes in writing and no later stage is run.

## 7. Harness (round 465)

The protocol above is implemented in two files and one workflow; nothing was dispatched in
round 465 and the spend remains ¥0.

- **`eval/multi-turn-fetch.mjs`** (`pnpm bench:multi-turn:fetch`): downloads the two frozen dev
  JSON files and the Spider SQLite archive, verifies byte lengths and the pinned SHA-256
  (`sparc` 360,855 B / `cef2fd55…`, `cosql` 3,783,440 B / `fd93ff85…`, `spider.zip` 206,211,357 B
  / `68fc3350…`), extracts only the 20 databases the dev slice touches plus their `sqlite`
  files, and records the manifest under `eval/.cache/multi-turn` (`MULTI_TURN_CACHE` overrides).
  An offline cache that fails the digest is refused; transient download failures retry; a zip
  missing any expected `spider/database/<db>/<db>.sqlite` is refused with the missing path.
- **`eval/multi-turn-arm.ts`** (`pnpm bench:multi-turn-arm`): loads the cache, verifies
  `eval/baseline/multi-turn-dev.json` against the sources' digests and per-dialogue counts,
  selects the seeded slice or a full stage, builds SQLite schemas from the real databases,
  runs each dialogue's turns sequentially for gold, arm A (stateless) and arm B (bounded
  `renderDialogueCard`, `maxTurns: 4`, `maxChars: 1200`) with `deepseek-chat` at temperature 0,
  and scores QEX through `judgeOfficial` (execution result sets). Its own `stageGate` refuses
  any stage whose `spent + 1.5 × projected` exceeds the stage cap; a non-slice stage also
  requires `--slice-cleared`. A stage that fails validation exits 4 before any call. The
  empty-card prompt is byte-identical to arm A's, asserted by tests.
- **`.github/workflows/multi-turn-arm.yml`**: a manual `workflow_dispatch` with `stage`
  (`slice` default, `sparc-full`, `cosql-full`), `spent`, `slice_cleared` and `concurrency`;
  it uses the org `DEEPSEEK_API_KEY` secret only, runs fetch, arm, and uploads
  `eval/out/multi-turn-arm.json` as an artifact. The concurrency group serialises dispatches
  so two stages cannot spend against the same cap.
- **Tests**: `test/multi-turn-arm.test.ts` (26 tests) covers artifact validation, slice and
  stage selection, prompt byte-identity, schema reading, stage gates, arm execution and token
  billing, verdicts, argument parsing and the CLI entry refusals; `test/multi-turn-fetch.test.ts`
  (10 tests) covers the offline cache, download, verification, retry and extraction refusals.

## 8. Outcome (round 465)

The slice was dispatched first (`52735371433`, 63 turns): arm A 25/63 = 39.68%, arm B
35/63 = 55.56%, delta +15.87pp, exact McNemar p = 0.00635, both datasets non-negative (SParC
+23.33pp, CoSQL +9.09pp), IEX 2 → 4, bill ¥0.0816 against the ¥0.2246 projection. That cleared
the +5pp bar with net discordant wins 11 (minimum 6), so the full stages were dispatched under
the staging rule: SParC full (`52735631398`, spent ¥0.0816) and CoSQL full (`52736860156`,
spent ¥1.4832), both accepted by `stageGate`.

| Stage | Turns (judged) | A QEX | B QEX | Delta | p | IEX A → B | Bill |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Slice | 63 (63) | 39.68% (25) | 55.56% (35) | +15.87pp | 0.00635 | 2 → 4 | ¥0.0816 |
| SParC full | 1,203 (1,199) | 42.95% (515) | 66.14% (793) | +23.19pp | 2.23e−62 | 48 → 189 | ¥1.4016 |
| CoSQL full | 1,007 (980) | 58.78% (576) | 68.67% (673) | +9.90pp | 3.52e−21 | 76 → 112 | ¥1.2122 |
| Pooled full dev | 2,210 (2,179) | 50.07% (1,091) | 67.28% (1,466) | +17.21pp | 2.91e−82 | 124 → 301 | **¥2.6954** |

The compact evidence is committed as `eval/baseline/multi-turn-outcome.json` (pinned by `test/multi-turn-arm.test.ts`); the full per-turn artifacts are `readings/465/` in the docs repository. 4 SParC and 27 CoSQL gold turns were unjudged and excluded. All three dispatches returned
`supported`; total spend was **¥2.6954** of the ¥10 arm cap. The result is a paired causal
statement about this pipeline and model: the bounded card is the only prompt difference and it
moves prompt-only execution accuracy from 50.07% to 67.28% pooled. It is not a leaderboard
submission, and it does not narrow the gap to the trained-regime MTSQL-R1 (79.0 / 79.9): that
requires fine-tuning or RL and remains outside this repository's scope. The card stays the
default when a session is used (the empty-card prompt is byte-identical to the stateless prompt),
and no further prompt-only multi-turn arm is planned on this axis.
