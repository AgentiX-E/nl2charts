# Three parallel ranking arms on nvBench 2.0

Round 525's variant-aware probability floor lifted the champion to chat-dev 40.24% / chat-test
38.58% / reasoner-dev 43.98% F1@3 on the composed pool, leaving a 39–42pp gap to the composed-pool
semantic oracle (82.27% / 79.23% / 82.67%). The loss is still ranking: a verified gold is in the
pool but the selector did not put it in the three slots. Round 526 splits that remaining work into
three independent arms run from the same commit on three parallel GitHub Runner dispatches, each
with its own pre-registered mechanism, gates and traffic-control settings.

## The three arms

All arms keep the composed 120-candidate pool, the chat-dev out-of-fold fit (folds 5, resamples
10000, seed 20270101), the four channel rosters and the round-507 dev gate. They differ only in
one fitted mechanism each:

1. **`template-calibration`** — the single Platt calibrator is replaced by one Platt map per chart
   template (`arc`, `rect`, `boxplot`, `point`, `xy`), fitted on the out-of-fold raw scores of the
   template's rows (`TEMPLATE_CALIBRATION_MIN_ROWS = 100` rows and both classes required; rarer or
   single-class templates keep the global calibrator). `ChannelPolicy.templateCalibrators` is
   optional and validated (`channel: templateCalibrators has unknown template '<name>'`).
2. **`overlap-exponent`** — the selection gain becomes `p * (1 - overlap)^exponent` with the
   pre-registered exponent grid `[0, 0.25, 0.5, 0.75, 1]`; for every exponent the floor grid is
   re-fitted on the chat-dev out-of-fold `full` replay and the pair with the highest F1@3 is frozen
   (exact tie keeps the larger exponent, then the larger floor). `0` ranks by calibrated probability
   alone; `1` is the round-504 factor.
3. **`origin-rank`** — the channel basis gains one feature, `originRankNorm = 1 / (1 + originRank)`
   (the model reply position the candidate descends from; 167 features / 168 weights). Only this
   arm lets the feature enter the fit; every other arm and every older policy keeps its weight at
   zero, so old policies load and score byte for byte.

## Traffic control and backoff per arm

Three parallel arms can hit the embedding endpoint together, so each arm's workflow run sets its
own pacing and retry envelope in `nvbench2-gvs.yml`:

| setting | env variable | value |
| --- | --- | --- |
| attempts (429 / 5xx) | `NVBENCH2_EMBEDDING_RETRIES` | 10 |
| base backoff | `NVBENCH2_EMBEDDING_RETRY_DELAY_MS` | 2000 ms, doubled per attempt |
| jitter | `NVBENCH2_EMBEDDING_RETRY_JITTER` | 0.5 |
| per-wait ceiling (also `Retry-After`) | `NVBENCH2_EMBEDDING_MAX_RETRY_DELAY_MS` | 60000 ms |
| minimum request spacing | `NVBENCH2_EMBEDDING_MIN_INTERVAL_MS` | 600 ms (dispatch input `embedding_interval_ms`) |
| adaptive spacing ceiling after 429 | `NVBENCH2_EMBEDDING_MAX_INTERVAL_MS` | 15000 ms |

The provider reads these overrides in `eval/providers.ts` on top of the zhipu profile; a 429
doubles the pacing floor up to the ceiling, honours `Retry-After`, and never retries a 400. The
workflow concurrency group includes the arm name so three dispatches run side by side without
cancelling each other, and each run uploads `nvbench2-gvs-zhipu-composed-channel-<arm>`.

## Gates and selection

Every arm is judged against the round-525 champion:

- per-roster dev gate: the round-507 bar unchanged (`chat-dev OOF delta >= 0`; `reasoner-dev delta
  >= +2.0pp`, paired 95% CI lower `> 0`, exact McNemar `p < 0.05`, more wins than losses);
- promotion: `reasoner-dev F1@3 > 43.98%` and `chat-dev OOF F1@3 >= 40.24% - 0.30pp (= 39.94%)`;
- test gate: exploratory chat test `>= 38.58% - 0.50pp (= 38.08%)`, 0 malformed, duplicate-field
  charts not above 7;
- cost: `<= CNY 0.05` embedding per arm, zero model calls.

If several arms pass, the champion is the one with the highest reasoner-dev F1@3 (tie: higher
chat-dev OOF, then higher chat test). An arm that fails is closed as a text2viz lever and the
champion reading stays at 40.24% / 38.58% / 43.98%. The full pre-registration is §26 of
`docs/design/nvbench2-gvs-preregistration.md`.

## Registered readings (three parallel Runner dispatches, head `8813e659`)

| arm | run (duration) | chat-dev OOF | reasoner-dev | chat test | outcome |
| --- | --- | ---: | ---: | ---: | --- |
| `template-calibration` | `53157139968` (309 s) | 40.27% | 43.93% | 38.60% | dev + test pass; fails promotion (43.93% <= 43.98%) -> closed as text2viz lever |
| `overlap-exponent` | `53157157865` (407 s) | **42.05%** | **45.61%** | **39.87%** | all gates pass; exponent 0, floor 0.03 -> champion |
| `origin-rank` | `53157175307` (336 s) | 40.40% | 43.96% | 38.90% | dev + test pass; fails promotion (43.96% <= 43.98%) -> closed as text2viz lever |

The chosen `overlap-exponent` arm drops the overlap discount entirely (exponent 0) and keeps floor
0.03, lifting the champion to chat-dev 42.05% / chat-test 39.87% / reasoner-dev 45.61% F1@3 at
+1.81 / +1.29 / +1.63pp over round 525; fallback 9 / 13 (test 12), 0 malformed, duplicate fields
76 -> 7, charts 2,201. Each arm spent CNY 0.0171 (zero model calls); round spend CNY 0.0513,
cumulative CNY 24.51. Closed count rises 36 -> 38 (text2viz 13/38).
