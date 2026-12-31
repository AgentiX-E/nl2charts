# nvBench 2.0 — Generate-Verify-Select (GVS) pre-registration and round 504 readout

Round 502 designed GVS as the training-free path toward the nvBench 2.0 prompting baseline, round 503
built its zero-call core and measured lexical grounding, and round 504 closed the first half of the
loop: an embedding grounding tier, a zero-call replay tool over frozen arm artifacts, and the first
readout of the default-prior selector on real frozen predictions.

## 1. What round 504 added

| module | role | coverage |
| --- | --- | --- |
| `eval/nvbench2/core/semantic.ts` | pure semantic tier: cosine, floor/ceiling mapping, top-4 mentions, merge that never lowers a lexical mention | 100/100/100/100 |
| `eval/nvbench2/embed-grounding.ts` | embedding provider seam (Zhipu `embedding-3` with `ZHIPU_API_KEY`, deterministic hash fallback) and one-batch grounding for all questions | 100/100/100/100 |
| `eval/nvbench2/replay-gvs.ts` (`pnpm bench:nvbench2:replay-gvs`) | zero-call replay of pool → verify → score → select over an arm artifact that keeps per-question `samples`; applies the shipped constraints first so the baseline equals the arm's published reading; reports paired bootstrap, exact McNemar, pool oracle, fallback count and shape checks | 100/100/100/100 |

Two verifier defects were found and fixed while building the replay (both with census evidence):

- `E_DUPLICATE_FIELD`: a field repeated across two channels cannot equal a gold (0 of 2,321 dev and
  0 of 2,260 test golds do it); the pool's replace edits created such charts and the selector kept
  them, lowering precision. The verifier now rejects them without asking the model.
- `E_AGG_ILLEGAL` on a fieldless aggregate is now also raised for `x` and `color` (0 of 3,530 gold x
  encodings carry an aggregate); a bare `count` on x had passed verification and was selected.

## 2. Frozen artifacts replayed (zero model calls)

Three retained GitHub Actions artifacts carry per-question `samples`:

| artifact id | arm | rules | samples | own F1@3 (pre-constraint) |
| --- | --- | --- | ---: | ---: |
| `15033365825` | deepseek-chat dev | count,ranks,corpus,corpus2,steps | 750 | 28.20% |
| `15032607503` | deepseek-reasoner dev | count,corpus,corpus2,steps | 750 | 32.57% |
| `15045171852` | deepseek-chat test | count,ranks,corpus,corpus2,steps | 751 | 30.50% |

Replay applies `SHIPPED_CHART_CONSTRAINTS` (`count-group-color`) before both the baseline and the pool.
The baseline reproduces the published shipped readings exactly for chat dev (28.20 → 31.96) and chat
test (30.50 → 33.02). The retained reasoner-dev artifact reads 32.57 → 35.26; the artifact behind the
published 34.92 no longer carries samples, so its replay baseline is the one its own samples produce.

## 3. Round 504 readout — default prior fails the bar (recorded as a closed lever)

`eval/nvbench2/replay-gvs.ts` with `DEFAULT_WEIGHTS`, lexical grounding, shipped constraints, k = 3:

| arm | baseline F1@3 | GVS F1@3 | delta | paired 95% CI | McNemar p | hit@3 base→GVS | precision base→GVS | pool oracle hit | fallback |
| --- | ---: | ---: | ---: | --- | ---: | --- | --- | ---: | ---: |
| chat dev | 31.96% | 30.88% | −1.08pp | [−2.12, −0.07] | 0.856 | 58.13 → 58.40% | 33.56 → 32.11% | 62.27% | 132/750 |
| reasoner dev | 35.26% | 33.96% | −1.31pp | [−2.48, −0.17] | 1.6e−4 | 60.27 → 62.80% | 44.56 → 38.71% | 65.47% | 141/750 |
| chat test | 33.02% | 31.71% | −1.31pp | [−2.23, −0.41] | 0.332 | 53.53 → 54.19% | 34.78 → 33.13% | 58.32% | 128/751 |

Offline `hash` embedding grounding on chat dev was also negative (30.65%, −1.31pp): the hash provider
is a determinism fixture, not a semantic model, and this reading is a harness proof only.

**Diagnosis.** The pool is ahead of the baseline (oracle hit is +4.14 / +5.20 / +4.79pp above baseline
hit@3), and the reasoner arm's hit@3 rises by +2.53pp. The loss is placement: the selector scores
edits above model charts and fills three slots (`min(k, verified)`). On chat dev the scored count is
unchanged (2,132 → 2,132 charts) but only 1,188 of 1,743 chosen candidates are the model's own, so 555
edits displace model charts; on reasoner dev 612 edits displace or add, and the chart count grows
1,612 → 1,890; on chat test 2,124 → 2,119 with 196 swaps and 288 replaces among the chosen. The edits
hit far less often than the `F1/2` stopping threshold implied by the F1 arithmetic: under
independence a candidate with hit probability `q` improves expected F1 iff `q > F1_current / 2`
(derived from `2(m+q)/(n+1+G) > 2m/(n+G)`), which at F1 ≈ 0.35–0.45 is ≈ 0.18–0.22; the logistic
score of the default prior is not calibrated to a hit probability and cannot be used as `q` directly.

The default-prior candidate therefore **fails the pre-registered dev bar** (+2.0pp with separated
CI), is recorded in `eval/baseline/closed-levers.json` as `nvbench2-gvs-default-prior`, and is not
promoted. No prompt byte, no constraint and no published reading changed.

## 4. Pre-registration for the next candidate

Candidate: `gvs-fitted-policy` — the same pool and verifiers, with selection control fitted inside
dev:

1. **Weights** over the five features fitted on dev only (5-fold by question; no test row is read
   during fitting or selection), and a calibration map from score to hit probability (Platt or
   isotonic, chosen on dev folds).
2. **Stopping rule**: add candidate `i` only when its calibrated `q_i · (1 − overlap(S))` exceeds
   `F1_current / 2` computed from the question's own current set (the exact F1 criterion above),
   instead of always filling to `k`.
3. **Candidate roster** (each priced by zero-call replay before any paid arm): preserve-model-order
   (never displace a verified model chart), and dropping the `swap`/`transform` sources when their
   fitted weight is not positive.

Pre-registered bars (unchanged from round 502):

- dev: F1@3 ≥ +2.0pp over the shipped baseline with a 10,000-resample paired bootstrap 95% CI lower
  bound above zero and exact McNemar p < 0.05 with `q+ > q−`;
- test: ≥ +1.0pp with CI lower bound above zero (the chat test artifact already read at the default
  prior is treated as exploratory; a fitted candidate must be confirmed on a test artifact that was
  not used for fitting, and on the reasoner test arm once a sample-carrying artifact exists);
- cost: zero model calls beyond the arm's existing reply; embedding grounding, when enabled, is the
  only added spend and stays below CNY 1 per split (Zhipu `embedding-3`, batched, cached, 429 backoff
  owned by the provider);
- shape: 0 malformed drafts, duplicate channel fields not increased, chart count not increased unless
  the stopping rule asks for it;
- discipline: one candidate per round, frozen artifact replay only; weights and thresholds frozen
  before the confirmatory test read; failure records a closed lever and leaves the champion intact.
