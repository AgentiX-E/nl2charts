# Three per-source arms on the per-source champion base

Round 527 promoted per-source Platt calibration (`source-calibration-zero`) on the exponent-0
base: chat-dev 42.07% / chat-test 40.09% / reasoner-dev 46.38% F1@3 at floor 0.02, against a
composed-pool semantic oracle of 82.27% / 79.23% / 82.67%. Round 528 keeps that base and tests
three further mechanisms, each on its own parallel Runner dispatch from the same commit.

## The three arms

All arms keep the composed 120-candidate pool, the chat-dev out-of-fold fit (folds 5, resamples
10000, seed 20270101), the four channel rosters, the round-507 dev gate, the champion base
`overlapExponent: 0` with ten per-source Platt maps, and the floor grid `[0, 0.005, 0.01, 0.02,
0.03, 0.05, 0.08, 0.12]` fitted on chat-dev out-of-fold `full`:

1. **`source-template-calibration-zero`** — joint source-by-template Platt maps on the
   out-of-fold raw scores of each (source, template) cell (`SOURCE_TEMPLATE_CALIBRATION_MIN_ROWS =
   100` rows with both classes; fallback to the source map, then the global map).
   `ChannelPolicy.sourceTemplateCalibrators` is consulted before `templateCalibrators`,
   `sourceCalibrators` and `calibrator`; the arm fits the ten source maps and the joint cells.
2. **`source-best-calibration-zero`** — per-source Platt/isotonic choice: for each source with at
   least `SOURCE_CALIBRATION_MIN_ROWS = 200` rows and both classes, both calibrators are fitted on
   that source's out-of-fold scores and the lower out-of-fold log-loss wins (tie keeps Platt).
   `sourceCalibration: 'best'` selects this path; `true` keeps the round-527 Platt-only maps.
3. **`warn-interaction-zero`** — verifier-warning times model interactions: three features
   `warnUngroundedModel`, `warnAggUngroundedModel`, `warnFilterUngroundedModel` appended after the
   round-527 warning indicators (173 features / 174 weights), each the matching warning bit times
   `modelAuthored`. Only this arm feeds warning codes into the fit rows and turns the
   interactions on; every other arm and every older policy keeps their weights at zero.

## Traffic control and backoff per arm

Each arm's dispatch keeps the round-527 retry and pacing envelope: 10 attempts on 429 / 5xx,
2000 ms exponential backoff, jitter 0.5, 60 s per-wait cap, 600 ms minimum spacing
(`embedding_interval_ms`) and a 15 s adaptive spacing ceiling after a 429, with a per-arm
concurrency group and artifact `nvbench2-gvs-zhipu-composed-channel-<arm>`.

## Gates and selection

Every arm is judged against the round-527 champion (chat-dev 42.07% / chat-test 40.09% /
reasoner-dev 46.38% F1@3):

- dev gate: the round-507 bar unchanged (chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp,
  paired 95% CI lower > 0, exact McNemar p < 0.05, more wins than losses);
- promotion: reasoner-dev F1@3 > 46.38% and chat-dev OOF F1@3 >= 41.77% (42.07% - 0.30pp);
- test gate: exploratory chat test >= 39.59% (40.09% - 0.50pp), 0 malformed, duplicate-field
  charts not above 7;
- cost: <= CNY 0.05 embedding per arm, zero model calls.

If several arms pass, the champion is the highest reasoner-dev F1@3 (tie: chat-dev OOF, then chat
test). A failing arm closes as a text2viz lever and the champion reading stays at 42.07% / 40.09%
/ 46.38%. Pre-registration is §28 of `docs/design/nvbench2-gvs-preregistration.md`.
