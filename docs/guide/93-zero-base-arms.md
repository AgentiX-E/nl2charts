# Three ranking arms on the exponent-0 champion base

Round 526 showed that the selection overlap discount no longer helps on the composed pool: the
`overlap-exponent` arm chose exponent 0 with floor 0.03 and lifted the champion to chat-dev 42.05%
/ chat-test 39.87% / reasoner-dev 45.61% F1@3, against a composed-pool semantic oracle of 82.27% /
79.23% / 82.67%. Ranking is now the calibrated probability `p` alone. Round 527 re-tests two
mechanisms that closed narrowly last round and adds one new one, each on the exponent-0 base and
each on its own parallel Runner dispatch from the same commit.

## The three arms

All arms keep the composed 120-candidate pool, the chat-dev out-of-fold fit (folds 5, resamples
10000, seed 20270101), the four channel rosters, the round-507 dev gate, and the champion base
`overlapExponent: 0` with the floor grid `[0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]` fitted
on chat-dev out-of-fold `full`:

1. **`template-calibration-zero`** — one Platt map per chart template (`arc`, `rect`, `boxplot`,
   `point`, `xy`) on the out-of-fold raw scores of that template's rows
   (`TEMPLATE_CALIBRATION_MIN_ROWS = 100` rows with both classes; global fallback otherwise).
2. **`source-calibration-zero`** — one Platt map per candidate source over the ten sources
   (`add-channel`, `replace`, `swap`, `mirror`, `aggregate`, `transform`, `filter`, `coerce`,
   `axis`, `shape`): `SOURCE_CALIBRATION_MIN_ROWS = 200` rows with both classes, global fallback
   otherwise. `ChannelPolicy.sourceCalibrators` is consulted after a template calibrator and
   before the global `calibrator`; the fitting rows record each candidate's `source`.
3. **`warn-features-zero`** — three verifier-warning indicators appended to the channel basis:
   `warnUngrounded`, `warnAggUngrounded`, `warnFilterUngrounded`, each 1 exactly when the
   candidate's verification verdict carries the matching soft `W_*` code (170 features / 171
   weights). Every other arm and every older policy keeps these weights at zero.

## Traffic control and backoff per arm

Each arm's workflow dispatch keeps the round-526 retry and pacing envelope: 10 attempts on 429 /
5xx, 2000 ms exponential backoff, jitter 0.5, 60 s per-wait cap, 600 ms minimum spacing
(`embedding_interval_ms`) and a 15 s adaptive spacing ceiling after a 429, with a per-arm
concurrency group and artifact `nvbench2-gvs-zhipu-composed-channel-<arm>`.

## Gates and selection

Every arm is judged against the round-526 champion (chat-dev 42.05% / chat-test 39.87% /
reasoner-dev 45.61% F1@3):

- dev gate: the round-507 bar unchanged (chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp,
  paired 95% CI lower > 0, exact McNemar p < 0.05, more wins than losses);
- promotion: reasoner-dev F1@3 > 45.61% and chat-dev OOF F1@3 >= 41.75% (42.05% - 0.30pp);
- test gate: exploratory chat test >= 39.37% (39.87% - 0.50pp), 0 malformed, duplicate-field
  charts not above 7;
- cost: <= CNY 0.05 embedding per arm, zero model calls.

If several arms pass, the champion is the highest reasoner-dev F1@3 (tie: chat-dev OOF, then chat
test). A failing arm closes as a text2viz lever and the champion reading stays at 42.05% / 39.87% /
45.61%. Pre-registration is §27 of `docs/design/nvbench2-gvs-preregistration.md`.
