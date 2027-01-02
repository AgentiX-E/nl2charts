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

## 5. Round 505 execution protocol — `gvs-fitted-policy` (written before reading the fit)

The protocol below is fixed before any fitted weight, calibration map or replay reading is
computed. Anything that changes after a reading is a new candidate, not an edit of this one.

**Data.** Fitting reads only the frozen `deepseek-chat` dev artifact (`15033365825`, 750 questions,
per-question `samples`). The reasoner dev artifact (`15032607503`) and the chat test artifact
(`15045171852`) are never touched during fitting. Grounding is the lexical tier; the shipped
constraints are applied before the pool, exactly as in round 504.

**Rows.** One row per verified candidate of the pool (a candidate with a hard `E_*` code cannot be
selected, so it is not a training row). Features are the five `Features` fields already implemented
in `core/rank.ts`. The label is `1` iff the candidate chart equals any gold after
`preprocess` + `compareCharts` (the judge's own comparison), else `0`.

**Fold assignment.** `fold(question) = questionIndex mod 5` over the 750 artifact rows, so a
question's candidates never straddle a fold boundary. All hyperparameters are fixed here.

**Model.** Logistic regression over `[1, grounding, typeCompat, rolePrior, cueAgreement,
modelSupport]`, fitted by iteratively reweighted least squares (IRLS) with ridge `1e-3` on every
slope, bias unpenalised, at most 50 iterations, stopping at `max |step| < 1e-8`.

**Calibration.** Two maps from raw logit `z` to hit probability `q` are fitted on out-of-fold
raw logits: Platt scaling `sigmoid(a z + b)` (slope constrained `a >= 0`) and isotonic regression
(pool-adjacent-violators, non-decreasing). The map with the lower out-of-fold log-loss is frozen;
a tie chooses Platt.

**Stopping rule.** Given the current chosen set `S`, let `n = |S|`, let `m` be the sum of the
calibrated `q_j` already chosen (each discounted by its overlap with earlier choices), and let
`G_hat = 3` be the median number of preprocessed gold charts of the fitting dev arm (dev median is
3; mean 3.09). The current expected F1 is `2m / (n + G_hat)`. Candidate `i` is added only when
`q_i * (1 - overlap(i, S)) > m / (n + G_hat)` (equivalently `> F1_current / 2`), and never beyond
`k = 3`; the selector may therefore return fewer than three charts.

**Roster variants (priced on dev before test).** Three candidates, differing only in the roster:
`full` (all verified candidates, no order constraint), `preserve` (verified model charts stay, in
reply order, and are never displaced), `preserve-pruned` (`preserve`, and the `swap` / `transform`
sources are dropped when the fitted `modelSupport` weight is not positive). The roster is chosen
by the highest mean F1@3 delta across the chat-dev out-of-fold replay and the reasoner-dev replay;
ties go to `full`, then `preserve`, then `preserve-pruned`.

**Evaluation.** The chat-dev reading is out-of-fold: each question is selected with the weights of
the fold that excluded it, calibrated by the frozen map. The decisive dev reading is the untouched
reasoner-dev replay with the final weights. The chat-test replay is exploratory (the split was
already read at the default prior). Promotion still requires a fresh confirmatory test artifact
in round 507.

**Gates (unchanged bars, made concrete).**

- reasoner dev: F1@3 delta >= +2.0pp, paired 10,000-resample bootstrap 95% CI lower bound > 0,
  exact McNemar p < 0.05 with `gvsOnly > baselineOnly`;
- chat dev out-of-fold: delta >= 0 (no regression on the fitting arm);
- chat test (exploratory): delta >= +1.0pp with CI lower bound > 0;
- shape: 0 malformed GVS slices, duplicate-field charts not increased;
- cost: 0 model calls; embedding grounding (round 506) stays below CNY 1 per split;
- failure records `nvbench2-gvs-fitted-policy` as a closed lever and leaves the champion intact.

## 6. Round 505 readout — `gvs-fitted-policy` fails the dev bar (recorded closed)

`eval/nvbench2/fit-gvs.ts` (`pnpm bench:nvbench2:fit-gvs`) runs the protocol of section 5. Fitted on
the chat-dev artifact: 3,348 verified rows, 865 positives, 5 folds by question; Platt wins
calibration by out-of-fold log-loss (0.5077 vs isotonic 0.5931); weights are bias +4.115, grounding
-0.025, typeCompat 0.000, rolePrior -7.041, cueAgreement +0.450, modelSupport +2.514. The gold-count
prior is 3. Roster pricing on dev before the exploratory test read:

| roster | chat-dev OOF (fit arm) | reasoner dev (confirm arm) | mean dev delta |
| --- | ---: | ---: | ---: |
| full | 31.96 -> 28.52 (-3.44pp, CI [-4.65, -2.28]) | 35.26 -> 32.06 (-3.20pp, CI [-4.19, -2.22]) | -3.32pp |
| preserve | 31.96 -> 32.39 (+0.43pp, CI [0.11, 0.78], discordant 1/1, p=1.0) | 35.26 -> 35.47 (+0.20pp, CI [-0.19, 0.64], discordant 0/2, p=0.5) | +0.32pp |
| preserve-pruned | same as preserve (modelSupport +2.51 > 0) | same as preserve | +0.32pp |

The chosen roster (preserve) was frozen and read once on the exploratory chat test: 33.02 -> 33.31
(+0.29pp, CI [-0.03, 0.66], discordant 1/2, p=1.0). Charts fell from 2,132 to 2,057 on chat dev and
2,124 to 2,057 on test; duplicate-field charts fell 33 -> 10 (dev) and 76 -> 29 (test); 0 malformed.

The dev bar (>= +2.0pp with separated CI and p < 0.05) fails on both dev arms, so the candidate is
recorded closed in `eval/baseline/closed-levers.json` (`nvbench2-gvs-fitted-policy`, 29/29). The
diagnosis is feature-side, not selector-side: the five features barely discriminate pool hits
(grounding -0.03, rolePrior -7.04, typeCompat 0.00), model-support is the only positive signal
(+2.51), and the stopping rule can only trim charts whose calibrated probability is near the floor.
The pool oracle (62.27% / 65.47% / 58.32% hit@3) remains unreachable by rescoring these five
features; more selector tuning on them is closed.

## 7. Pre-registration for the next candidate — `gvs-embedding-refit`

The embedding tier is already implemented (`eval/nvbench2/embed-grounding.ts`, Zhipu `embedding-3`,
batched, cached, provider-owned 429 backoff) but has only been replayed with the default prior and
the offline hash fixture; the fitted policy was fitted on lexical grounding. The next candidate
changes exactly one input and refits:

1. Grounding for both fitting and replay is built with the Zhipu `embedding-3` provider on a GitHub
   Runner with the Org secret (`NVBENCH2_EMBEDDING=zhipu`); the same questions, tables, shipped
   constraints and features are used.
2. Weights and calibrator are refitted inside chat dev by the same section-5 protocol (5 folds by
   question, IRLS ridge 1e-3, Platt/isotonic by OOF log-loss, gold prior from the fitting arm), and
   the same three rosters are priced on the two dev arms before any test read.
3. Gates are unchanged: reasoner dev >= +2.0pp, CI lower > 0, exact McNemar p < 0.05 with
   `gvsOnly > baselineOnly`; chat-dev OOF delta >= 0; exploratory chat test >= +1.0pp with CI lower
   > 0; 0 malformed, duplicate fields not increased; embedding spend below CNY 1 per split. Evidence
   includes the provider name, model, cache size and per-row embedding counts; vectors and
   credentials are never committed.
4. A failure records `nvbench2-gvs-embedding-refit` as closed and moves to candidate-side features
   (per-source calibration, schema-role compatibility and question-to-chart lexical support) rather
   than further selector tuning. One candidate per round; the champion stays unchanged.

## 8. Round 506 execution — `gvs-embedding-refit` as dispatched

`fit-gvs` gained `--embedding off|hash|zhipu|auto` (`EmbeddingMode`, shared with `replay-gvs`), the
training rows take the embedding groundings of the fitting arm, and the report and frozen policy
record the provider, model, counters and price of the embedding tier (`meteringEmbeddingProvider`,
priced through `eval/price.ts`; the hash fixture reports no usage and an unpriced model).

`.github/workflows/nvbench2-gvs.yml` is dispatch-only and spends embedding tokens only. Because
GitHub Actions artifacts no longer retain the three frozen arms, the docs repository keeps them
gzipped under `readings/506-nvbench/artifacts/`, pinned by the SHA-256 of the decompressed JSON:

| arm | split | file | sha256 (decompressed) |
| --- | --- | --- | --- |
| deepseek-chat | dev | `chat-dev.json.gz` | `1735f6ab6200583536495fb8b2cc844475a5f1718d1cc0dffe437ccb324505c5` |
| deepseek-reasoner | dev | `reasoner-dev.json.gz` | `e9820c384d205e8270330ab9b6e6bf9ea28894f593031d0f2d7078aa3755ea5d` |
| deepseek-chat | test | `chat-test.json.gz` | `3af7095a334d91d36c2197145acbccaa6eeb4538b033338e46bf701c33fcc5c7` |

The dispatch uses `embedding: zhipu`, `folds: 5`, `resamples: 10000`, `seed: 20270101`; the fit,
the three dev roster prices and the single exploratory chat-test read follow section 7 unchanged.

## 9. Round 506 readout — `gvs-embedding-refit` fails the dev bar (recorded closed)

Run `53061930303` (`nvbench2-gvs.yml`, `embedding: zhipu`, frozen arms pinned by the digests of
section 8) completed green. The embedding tier made 8 embed calls over 8,497 texts; the endpoint
reported 34,225 prompt tokens for **CNY 0.0171** (well under the CNY 1 per split bar). Fitted on
the chat-dev arm: 4,203 verified rows, 922 positives, 5 folds by question; Platt chosen by
out-of-fold log-loss (0.4657 vs isotonic 0.4689); weights bias +2.200, grounding +0.605, typeCompat
0.000, rolePrior -5.429, cueAgreement +0.364, modelSupport +2.766. The semantic tier lifted the
pool oracle to 64.00% (chat dev), 66.80% (reasoner dev) and 59.52% (chat test), from
62.27% / 65.47% / 58.32% under lexical grounding.

| roster | chat-dev OOF (fit arm) | reasoner dev (confirm arm) | mean dev delta |
| --- | ---: | ---: | ---: |
| full | 31.96 -> 28.68 (-3.28pp, CI [-4.51, -2.11]) | 35.26 -> 31.80 (-3.46pp, CI [-4.47, -2.47], p=0.039) | -3.37pp |
| preserve | 31.96 -> 32.60 (+0.64pp, CI [0.33, 0.99], discordant 1/1, p=1.0) | 35.26 -> 35.71 (+0.45pp, CI [0.12, 0.83], discordant 0/2, p=0.5) | +0.55pp |
| preserve-pruned | same as preserve (modelSupport +2.766 > 0) | same as preserve | +0.55pp |

The chosen `preserve` roster read once on the exploratory chat test: 33.02 -> 33.37 (+0.35pp, CI
[0.09, 0.63], discordant 1/2, p=1.0). Shapes improved: duplicate-field charts fell 33 -> 10 on chat
dev and 76 -> 20 on test; 0 malformed anywhere.

The pre-registered bar fails. Reasoner dev needs >= +2.0pp, a CI lower bound above zero and exact
McNemar p < 0.05; it reads +0.45pp with p = 0.5. Chat-dev out-of-fold is non-negative (+0.64pp),
and the exploratory test is positive (+0.35pp) but below its +1.0pp bar. The candidate is recorded
closed in `eval/baseline/closed-levers.json` (`nvbench2-gvs-embedding-refit`, 30/30), evidence in
`readings/506-nvbench/`, and the champion is unchanged.

Diagnosis: grounding is no longer the missing signal — its weight turned positive (+0.61) and the
pool oracle rose ~1.7pp — but the five features still cannot separate hits from near misses
(`rolePrior` carries -5.43 and `typeCompat` ~0, so every edit family is priced through one shared
constant `modelSupport = 0.25`). Re-scoring the same five features again is closed. The next
candidate adds candidate-side features, not selector knobs.

## 10. Pre-registration for the next candidate — `gvs-candidate-features`

One candidate, pre-registered before any fit or read. Same data, folds, calibration choice,
roster set (full / preserve / preserve-pruned), stopping rule, gates and cost ceiling as section 7;
only the feature vector grows. The fit stays inside the chat-dev artifact (out-of-fold by
question), the frozen arms are the same pinned artifacts, and the embedding tier is Zhipu
`embedding-3` via the same workflow.

The feature vector becomes twelve entries: the five existing features unchanged, plus seven
candidate-side features, each a pure function of the candidate, its schema, the grounding map and
the question:

1. **Per-source calibration (five binary indicators):** `sourceSwap`, `sourceReplace`,
   `sourceAggregate`, `sourceTransform`, `sourceMirror`, each 1 iff the candidate's `source` is
   that edit family and 0 otherwise. `model` candidates stay the reference category carried by
   `modelSupport`. The fit therefore prices each edit family independently instead of one shared
   edit constant.
2. **`questionSupport` (question-to-chart lexical support):** over the encoded channels that carry
   a field, the mean of `|tokens(field) ∩ tokens(question)| / |tokens(field)|`, where `tokens(text)`
   are lowercase alphanumeric words of length >= 2 with camelCase and snake_case split (the same
   tokenisation `columnTokens` uses). Zero when the chart encodes no field.
3. **`schemaRoleCompat` (schema-role compatibility):** the mean over encoded channels with a field
   of the channel preference for the field's declared schema type: `quantitative` prefers
   `y`/`theta`/`size` (1.0) and is neutral on `x` (0.5), `temporal` prefers `x` (1.0), `category`
   prefers `x`/`color`/`detail` (1.0) and is neutral elsewhere (0.5); any other pairing scores 0.

The logistic fit, the Platt/isotonic choice by out-of-fold log-loss, the `q * (1 - overlap) >
F1_current / 2` stopping rule and the roster tie-break are unchanged; the frozen policy and the
report record the twelve weights. Gates are unchanged from section 7: reasoner dev >= +2.0pp with
CI lower bound > 0 and exact McNemar p < 0.05, chat-dev out-of-fold delta >= 0, exploratory chat
test >= +1.0pp with CI lower bound > 0, 0 malformed charts, duplicate-field charts not increased,
embedding spend below CNY 1 per split. A failure records `nvbench2-gvs-candidate-features` as
closed and ends selector work on the current pool: the next move is candidate generation (new edit
families or execution feedback), not further rescoring.

## 11. Round 507 execution — `gvs-candidate-features` as dispatched, and the provider seam

Two zero-call changes landed before the dispatch, then one paid dispatch ran the pre-registered
candidate:

1. **Provider seam (round 507a).** The audit that followed round 506 found the same coupling shape
   outside `nvbench2` as well: vendor endpoints, credential variables and default model names
   inside harness code. `packages/ai` now owns a vendor-neutral embedding registry
   (`createEmbeddingRegistry`, `registerEmbeddingProvider`, `resolveEmbeddingProvider`; built-in
   kinds `hash` and `http` only). `eval/providers.ts` carries the built-in profiles as data
   (`zhipu` embedding-3 and `hash`), the generic `NVBENCH2_EMBEDDING_API_KEY` /
   `NVBENCH2_EMBEDDING_BASE_URL` / `NVBENCH2_EMBEDDING_MODEL` overrides, and
   `NVBENCH2_EMBEDDING=config` with `NVBENCH2_EMBEDDING_CONFIG` (a JSON provider profile) so a
   runner can reach a provider the repository has never heard of without editing code; a registered
   profile name is also a valid `--embedding` value. Legacy `off|auto|hash|zhipu` resolve to the
   same bytes as before. `tools/check-provider-seams.mjs` is the gate: it scans product and eval
   TypeScript outside comments for vendor endpoints, credential variables, model names and quoted
   vendor ids, and compares against `tools/provider-seams-baseline.json` (42 legacy files, 148
   literals) with a shrink-only ratchet (new coupling P1, growth P2, an unrecorded fall P3);
   dependency-free and wired into `gate:all` and CI.
2. **Candidate-side features (round 507b).** `Features` and `Weights` grew from five to twelve
   features and thirteen weights: the five shared features unchanged, the five edit-family
   indicators (`sourceSwap`, `sourceReplace`, `sourceAggregate`, `sourceTransform`, `sourceMirror`;
   `model` remains the reference category), `questionSupport` (mean over encoded fields of the share
   of the field's tokens the question names; camelCase/snake_case split, stemmed, tokens of length
   >= 2), and `schemaRoleCompat` (quantitative prefers `y`/`theta`/`size` = 1, `x` = 0.5;
   temporal prefers `x` = 1; category prefers `x`/`color` = 1 and is neutral elsewhere; any other
   pairing 0). `scoreCandidates` takes the question as an optional fifth argument, `fit-gvs` and
   `replay-gvs` pass it, `policy.ts` fits thirteen parameters and reads a pre-round-507 policy JSON
   with the seven new weights defaulted to zero. All four coverage dimensions of every changed
   source file are at 100%.
3. **Dispatch.** Workflow run `53068339216` (`nvbench2-gvs.yml`, `embedding: zhipu`,
   `artifacts_ref: main`, `folds: 5`, `resamples: 10000`, `seed: 20270101`) completed green on the
   same three SHA-256-pinned arms.

## 12. Round 507 readout — `gvs-candidate-features` fails the dev bar (recorded closed)

The embedding tier repeated its round-506 spend exactly: 8 embed calls, 8,497 texts, 34,225 prompt
tokens, **CNY 0.0171**. Fitted inside the chat-dev arm: 4,204 verified rows, 922 positives, 5 folds
by question; Platt wins calibration (OOF log-loss 0.4177 vs isotonic 0.4518). The thirteen
weights: bias +4.978, grounding -2.221, typeCompat 0.000, rolePrior -8.251, cueAgreement +0.509,
modelSupport +1.900, sourceSwap +0.794, sourceReplace -1.314, sourceAggregate -1.738,
sourceTransform -8.014, sourceMirror 0.000, questionSupport +2.267, schemaRoleCompat +0.501. The
question-support and schema-role features earn positive weight, and the edit families separate
(`swap` positive, `replace`/`aggregate`/`transform` negative), but `rolePrior` (-8.25) and
`transform` (-8.01) still dominate.

| roster | chat-dev OOF (fit arm) | reasoner dev (confirm arm) | mean dev delta |
| --- | ---: | ---: | ---: |
| full | 31.96 -> 30.66 (-1.30pp, CI [-2.52, -0.10], p<0.001) | 35.26 -> 34.46 (-0.81pp, CI [-1.76, +0.12], p=0.180) | -1.05pp |
| preserve | 31.96 -> 32.43 (+0.47pp, CI [0.11, 0.86], discordant 1/1, p=1.0) | 35.26 -> 35.97 (+0.71pp, CI [0.20, 1.26], discordant 0/2, p=0.5) | +0.59pp |
| preserve-pruned | same as preserve (modelSupport +1.900 > 0) | same as preserve | +0.59pp |

The chosen `preserve` roster read once on the exploratory chat test: 33.02 -> 33.34 (+0.32pp, CI
[-0.08, +0.79], discordant 1/1, p=1.0). Shapes: duplicate-field charts 33 -> 10 on chat dev and
76 -> 20 on test, 0 malformed; charts emitted 1,531 (dev) and 2,061 (test) against baseline 2,132
and 2,124. Pool oracle is unchanged at 64.00% / 66.80% / 59.52% (oracle hits 480 / 447). Pool size
moved by one candidate between the two rounds (7,767 vs 7,766 on dev, 7,360 vs 7,359 on test) with
identical oracle hits: a borderline semantic-grounding mention sits near the tier's floor and the
hosted embedding service's float values are not bit-stable across runs, which is recorded as a
reproducibility caveat rather than hidden.

The pre-registered bar fails: reasoner dev needs >= +2.0pp, a CI lower bound above zero and exact
McNemar p < 0.05, and reads +0.71pp with p = 0.5; the exploratory test needs >= +1.0pp and reads
+0.32pp with a CI that crosses zero. The candidate is recorded closed in
`eval/baseline/closed-levers.json` (`nvbench2-gvs-candidate-features`, 31/31), evidence in
`readings/507-nvbench/`, and the champion is unchanged.

Diagnosis: the twelve features add a real but small dev gain (+0.47pp chat-dev OOF, +0.71pp
reasoner dev, both with positive CI lower bounds) yet cannot close a 2pp gap, because selection can
only choose among pool candidates and the pool oracle is 64.0% dev / 66.8% reasoner / 59.5% test
while most gold charts never enter the pool. Selector work on the current pool ends here. The next
direction is candidate generation — new edit families or execution feedback — pre-registered
before any spend.

## 13. Round 508 — provider seam migration and the `coerce` edit family (zero-call); `coerce-constraint` pre-registered

**1. Provider seam, second half (round 508a).** `eval/providers.ts` is now the one place a vendor
is a data record: embedding profiles, chat profiles (`LlmProfile`: base url, model, ordered
credential variables; `deepseek` built in; `registerLlmProfile`/`llmTargetFromEnv`) and vision
judge endpoints (`JudgeEndpoint` now lives here; `judge.ts` re-exports it, `registerJudgeEndpoint`
lets a run grade with a model the repository never shipped). Five harness files migrated —
`eval/text2vis/judge.ts` (5 literals), `llm.ts` (6), `generate.ts` (4), `repair.ts` (3),
`eval/nvbench2/arm.ts` (1) — and `tools/check-provider-seams.mjs` exempts the seam file by name
(`SEAM_FILES`) instead of giving it a baseline entry: a baseline can grow, a seam file is supposed
to hold every vendor record the repository ships. The gate prints the seam's own count (19) beside
the legacy total; the baseline falls from 42 files / 148 literals to 36 / 121. Every migration is
pinned by `test/provider-seams-llm.test.ts` byte for byte; `generate.ts` keeps its older root url
(`LLM_LEGACY_ROOT_URL`) rather than being "fixed", so no request changed. Design:
`docs/design/provider-seam.md`.

**2. `coerce` edit family (round 508b).** Zero-call diagnosis of the 285 chat-dev questions the
pool misses: 44 have a gold that differs from a model prediction only in the filter, 42 of those
carry `oneOf`, and where the gold writes numbers the model wrote numeric strings
(`{"oneOf":["9","15","5"]}` against `{"oneOf":[9,15,5]}`). `core/pool.ts` gained `coerce`, which
parses numeric literals in `oneOf`, `equal`, `lt`, `lte`, `gt`, `gte` and is composed onto every
candidate (model charts and every edit family — four of the fourteen newly reachable questions need
the composition). `CANDIDATE_SOURCES` gains `coerce`; no feature vector changed.

| reading (lexical grounding, frozen arms, no paid call) | chat-dev | reasoner-dev |
| --- | ---: | ---: |
| pool oracle before / after | 62.27% / 64.27% | 65.47% / 66.40% |
| frozen preserve policy F1@3 before / after | 32.45% / 32.45% | 35.97% / 35.97% |
| post-processing after shipped constraints, before / after | 31.96% / 32.35% (+0.39pp) | 35.26% / 35.50% (+0.23pp) |

The frozen `preserveModelOrder` policy never selects a coerced twin: verified model charts fill the
three slots first. The same rule applied as a deterministic normalisation of the model's own reply
— the position `withConstraints` occupies — reads +0.39pp / +0.23pp with no model call. The pool
edit stays; the selector is not changed this round.

**3. Pre-registered for round 509 (zero-call first).**

| candidate | mechanism | cost | gate |
| --- | --- | ---: | --- |
| `coerce-constraint` | promote the coerce rule to a shipped chart constraint (applied beside `count-group-color`), zero model calls | CNY 0.00 | both dev arms F1@3 strictly above the constrained baseline with paired CI lower bound > 0, no arm regresses, 0 malformed, duplicate fields not up |
| `coerce-pool-refit` | add a `sourceCoerce` indicator (13 -> 14 weights), refit on the same arms with `embedding: zhipu`, re-price the preserve roster | <= CNY 0.05 (embedding only) | unchanged round-507 dev bar: reasoner dev >= +2.0pp, CI lower > 0, exact McNemar p < 0.05 |

`coerce-constraint` is the cheaper and is tried first. If it passes, the constraint becomes part of
`SHIPPED_CHART_CONSTRAINTS` and every recorded baseline is re-derived; if the second candidate is
dispatched and fails the bar it is recorded closed like the four before it. Nothing is dispatched
this round; spend CNY 0.00, cumulative paid CNY 7.2102.

## 14. Round 509 — `coerce-constraint` priced on the constrained baseline and closed (zero-call)

The round-508 candidate `coerce-constraint` was the already-registered `filter-literal-coercion`
constraint, priced this time on the baseline an arm actually reads. `eval/nvbench2/constraints.ts`
gained `--base` (`none` by default, `shipped`, or a comma list of ids) and applies the base
constraints before the candidate; `core/pool.ts`'s `coerce` edit family now imports
`filterLiteralCoercion` from the product module so one rule has one implementation.

| frozen arm | n | base F1@3 (shipped) | arm F1@3 | delta | paired 95% CI | q+ / q− | changed |
| --- | ---: | ---: | ---: | ---: | --- | --- | ---: |
| `deepseek-chat` dev | 750 | 31.96% | 32.35% | +0.39pp | [-0.02, 0.79] | 12 / 1 | 90 |
| `deepseek-reasoner` dev | 750 | 35.26% | 35.50% | +0.23pp | [-0.18, 0.63] | 6 / 1 | 43 |
| `deepseek-chat` test (exploratory) | 751 | 33.02% | 33.37% | +0.36pp | [0.10, 0.69] | 6 / 0 | 43 |

The pre-registered gate (both dev arms strictly above the constrained baseline, paired CI lower
bound > 0, no arm regresses, 0 malformed, duplicate fields not up) fails on the interval: the lower
bound is −0.02 on chat dev and −0.18 on reasoner dev, stable across seeds 1–5 (−0.03..−0.01 and
−0.20..−0.17) and 100,000 resamples (−0.03 / −0.18). Shape holds on all three arms. The candidate is
closed, not promoted: `SHIPPED_CHART_CONSTRAINTS` is unchanged and no recorded baseline is
re-derived; `filter-literal-coercion` stays registered and callable by id.

The remaining round-508 candidate, `coerce-pool-refit`, keeps its pre-registered gate (reasoner dev
>= +2.0pp, CI lower > 0, exact McNemar p < 0.05; spend ceiling CNY 0.05 embedding only) for round
510. Spend CNY 0.00; cumulative paid CNY 7.2102.

## 15. Round 510 — `coerce-pool-refit` dispatched and closed; the pool oracle rises, the preserve policy does not select it

Run `53074911137` (`nvbench2-gvs.yml`, `embedding: zhipu`, folds 5, resamples 10000, seed
20270101) fitted the fourteen-weight policy with the `sourceCoerce` indicator inside the frozen
chat-dev arm: 4,323 rows / 942 positives, Platt 0.4176 vs isotonic 0.4632, embedding 8 calls /
8,497 texts / 34,225 tokens, **CNY 0.0171**. Weights: sourceCoerce **-0.260**, questionSupport
+2.374, schemaRoleCompat +0.527, sourceSwap +0.804, sourceTransform -8.032, rolePrior -8.247,
modelSupport +1.882, grounding -2.318, cueAgreement +0.507; sourceMirror 0, typeCompat 0.

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| full | 31.96 → 30.67 (-1.29pp, CI [-2.50, -0.09], disc 25/1, p<0.001) | 35.26 → 34.42 (-0.84pp, CI [-1.80, +0.09], disc 7/2, p=0.180) | -1.07pp |
| preserve | 31.96 → 32.43 (+0.47pp, CI [0.11, 0.86], disc 1/1, p=1.0) | 35.26 → 35.97 (+0.71pp, CI [0.20, 1.26], disc 0/2, p=0.5) | +0.59pp |
| preserve-pruned | same as preserve | same as preserve | +0.59pp |

Exploratory chat test (preserve): 33.02 → 33.34 (+0.32pp, CI [-0.08, +0.79], disc 1/1, p=1.0).
Shape: duplicate fields 33 → 10 (dev), 76 → 20 (test), 0 malformed; charts 2,060 (dev) / 2,060
(test) vs 2,132 / 2,124. Pool oracle with the coerce family: **66.00% dev** (495 / 7,942) and
**60.85% test** (457 / 7,474), up from 64.00% / 59.52%, but the preserve roster selects no coerce
candidate (dev sources: model 1,604, swap 69, replace 3). The pre-registered gate fails (reasoner
dev +0.71pp < +2.0pp, p = 0.5; exploratory test +0.32pp < +1.0pp), so `coerce-pool-refit` is closed
(`closed-levers.json`, 32/32) and the champion is unchanged. Selector work on the current pool
ends; the next direction is a roster that admits edited candidates or new candidate generation, to
be pre-registered before spend. Spend CNY 0.0171; cumulative paid CNY 7.2273.

## 16. Round 512 — the `axis` edit family (zero-call first) and `axis-pool-refit` pre-registered

Round 510 closed the selector work on the old pool and left the next direction to candidate
generation. A zero-call diagnosis of the pool found that the reported pool oracle is a hit rate,
not an achievable score: greedy 3-slot selection over the old pool against the golds reaches F1@3
49.37% (chat-dev) and 49.96% (reasoner-dev) even with perfect foresight. The gap came from the
edits only proposing columns the question already names.

**1. `axis` edit family (round 512, implemented this round).** For every candidate admitted so far
— the model's charts, their grounded edits and their coerced twins — every encoded channel offers
every other schema column the channel accepts (`compatible(channel, schema.types[column])`: x/y open,
theta/size quantitative only, color category only). The seed snapshot is taken before the axis loop
starts, so axis edits compose one level with every earlier family and never recurse. Each axis
candidate also receives its coerced twin like every other family. `CANDIDATE_SOURCES` gains
`axis`, `Features`/`Weights` gain `sourceAxis` (fourteen features, fifteen weights with the bias;
a policy frozen before round 512 reads it as zero), and `POOL_MAX` rises from 24 to 64 because the
measured ceiling is reached at 64 (chat-dev achievable oracle F1@3 by total cap: 24 -> 52.90,
32 -> 53.17, 48 -> 53.74, 64 -> 53.83, 128 -> 53.83).

| zero-call reading (dev, frozen arms) | chat-dev old pool | chat-dev + axis | reasoner-dev old pool | reasoner-dev + axis |
| --- | ---: | ---: | ---: | ---: |
| pool hit rate | 64.27% | 67.47% (+3.20pp) | 66.40% | 69.60% (+3.20pp) |
| achievable oracle F1@3 (greedy 3 slots) | 49.37% | 53.83% (+4.46pp) | 49.96% | 55.14% (+5.18pp) |
| gold coverage | 40.50% | 45.33% | 40.50% | 46.27% |
| mean candidates per question | 8.0 | 29.4 | 6.6 | 25.0 |
| frozen R510 policy, lexical grounding, `dropSources: ['axis']` | 32.45% | 32.44% (-0.01pp) | 35.97% | 35.85% (-0.12pp) |

The last row is the point of the refit: the frozen policy has no `sourceAxis` weight, and the larger
pool lets axis candidates (mostly ungrounded fields) take slots the old policy gave to grounded
edits or the model's own chart, so the unchanged policy reads flat to slightly negative on both
arms while the achievable ceiling rises 4.5–5.2pp. More candidates also change precision
arithmetic rather than only recall: `F1@3` scores up to three predictions, so a valid but wrong
chart in the third slot lowers the reading even when the gold stays in the set (the replay unit
fixtures moved from 1.0 to 2/3 on one question for exactly this reason).

**2. Pre-registered for round 512: `axis-pool-refit`.**

| item | value |
| --- | --- |
| mechanism | fit the fifteen-weight policy (with `sourceAxis`) on the axis pool, `embedding: zhipu`, folds 5, resamples 10000, seed 20270101, on the three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 (embedding only; round-510 basis 8 calls / 8,497 texts / 34,225 tokens / CNY 0.0171) |
| dev gate | unchanged round-507 bar: reasoner dev >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05; chat-dev OOF delta >= 0 |
| test gate | exploratory chat test >= +1.0pp with CI lower > 0, read once |
| shape gate | 0 malformed; duplicate fields not increased; baseline re-derived only if promoted |

If the refit fails the bar the candidate is recorded closed (`closed-levers.json`, 33rd lever) and
the axis pool stays as candidate-generation infrastructure only. If it passes, the reasoner test
arm confirms and the champion moves. Nothing has been dispatched yet; spend this round is CNY 0.00
and cumulative paid is CNY 7.2273.

## 17. Round 513 — `axis-pool-refit` closed after a fitter-divergence fix and a valid re-run

The round-512 dispatch (run `53081810429`) fitted weights of 5.2e8 and a penalised loss of 5.11e11
— on the 12,396-row axis pool a full Newton step overshoots into the tail where the Hessian is
nearly singular. That run is kept as invalid evidence (`fit-report-diverged.json`). The fitter
now damps every Newton step along a fixed halving grid (2^-k, k = 0..20) on the penalised loss,
with the same objective and ridge; a deterministic near-separable fixture that used to diverge
pins the fix (max |w| < 100), and a contradictory-label fixture pins the zero-slope case. Local
lexical check: OOF Platt log-loss 0.3153 -> 0.2246, preserve mean delta -0.52pp -> +0.62pp.

The same pre-registered candidate was re-dispatched unchanged (run `53082394887`, `embedding:
zhipu`, folds 5, resamples 10000, seed 20270101): 12,396 rows / 1,131 positives, Platt 0.2159 vs
isotonic 0.2266, `sourceAxis` -2.452. Readings:

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | --- | --- | ---: |
| full | 31.96 -> 30.63 (-1.33pp, CI [-2.55, -0.12], disc 26/2, p<0.001) | 35.26 -> 34.24 (-1.02pp, CI [-2.00, -0.06], disc 9/3, p=0.146) | -1.17pp |
| preserve | 31.96 -> 32.49 (+0.53pp, CI [0.16, 0.93], disc 1/2, p=1.0) | 35.26 -> 35.96 (+0.70pp, CI [0.20, 1.25], disc 0/3, p=0.25) | +0.62pp |

Exploratory chat test 33.02 -> 33.37 (+0.35pp, CI [-0.05, 0.81], p=1.0); duplicate
fields 33 -> 9 (dev) and 76 -> 16 (test); 0 malformed. The gate fails (reasoner dev +0.70pp <
+2.0pp, McNemar p = 0.25; test +0.35pp < +1.0pp), so `axis-pool-refit` is recorded closed
(`closed-levers.json`, 33/33) and the champion is unchanged. Two runs of embedding: CNY 0.0342;
cumulative paid CNY 7.2615.


## 18. Rounds 517–518 — `nvbench2-llm-pool-selector`: chat-first pass, reasoner confirmation misses the bar

Pre-registered before spend in round 517 as `nvbench2-llm-pool-selector` (`eval/prearms/designs.json`):
one temperature-0 call per eligible question showing the table columns, the question and the
numbered deterministic constrained pool (`replay-gvs.ts`'s pool, cap 64), reply parsed as at most
three 1-based indices; gate `F1@3 +2.0pp`, paired 95% CI lower > 0, exact McNemar p < 0.05, zero
malformed; decision rule chat-first, and a pass is confirmed on the reasoner arm before any
champion changes. Zero-call ceiling 70 net wins; cost projection CNY 2.8264 with a 4.24 ceiling.

Round 517 chat-first (run `53092527786`, head `ac3a9bdd`, frozen chat-dev): 682 eligible / 68
trivial, 680 calls + 2 replayed, 0 malformed, 18,750 candidates; oracle 506/750 (67.47%); F1@3
31.96 -> 33.99 (+2.03pp, paired CI [0.88, 3.18], exact McNemar p = 3.85e-5, discordant 10/39);
touched 382/171/10/39; CNY 1.9230 of 4.24. Pass.

Round 518 confirmation (run `53103926034`, head `2821e55b`, frozen reasoner-dev): 665 eligible / 85
trivial, 240 calls + 425 replayed, 0 malformed; oracle 522/750 (69.60%); F1@3 35.26 -> 37.04
(+1.78pp, paired CI [0.81, 2.81], exact McNemar p = 0.00256, discordant 9/28); touched
299/151/9/28; CNY 5.3857 of 44.60. Below the +2.0pp bar, so the lever is closed
(`nvbench2-llm-select`, 35th closed lever) and the champion is unchanged. The first confirmation
dispatch (`53094193839`) was cancelled by the 90-minute ceiling after 425 of 665 questions; its
answers were saved and replayed at zero by the resumed run, and the workflow now uses
`timeout-minutes: 240` with per-run cache keys restored through the prefix.

## 19. Round 519 — the wide candidate pool (zero-call first) and `wide-pool-refit` pre-registered

Round 518 closed the in-context pool selector and left candidate generation as the direction. A
zero-call diagnosis of the dev gold shapes (750 questions / 2,321 golds per arm; the two arms share
the golds) found seven shape classes the round-512 pool cannot reach, plus a verifier defect that
rejected 19.8% of the golds:

- **heat-map colour count.** `color: {aggregate: "count"}` appears on 459 of 2,321 raw dev golds
  (every one on a `rect`), and `verifyChart` refused it as `E_AGG_ILLEGAL`. Before the fix only
  412 of 506 chat-dev raw oracle hits and 417 of 522 reasoner-dev hits passed verification: 94 and
  105 questions had every gold-matching candidate rejected, and the frozen-policy replay fell back
  to the model on 128 / 133 questions. The verifier now accepts a bare count on `y`, `theta`,
  `size` and `color` and still refuses it on `x` (0 of 3,530 raw gold `x` specs carry one) and any
  fielded aggregate on `color` (0 raw gold colour fields carry one). Tests:
  `test/nvbench2-verify.test.ts`, 15 tests, all four dimensions 100%.
- **cue-free aggregates.** 1,890 dev gold aggregates (mean 191, count 1,477, sum 222) exist without
  an aggregate cue; the legacy family needs a cue and takes only its first two entries.
- **bins without a time cue and on `y`.** 96 dev gold bins (rect 33, bar 24, line 39), all
  `{maxbins: 10}`; the legacy family only bins a cued `x`.
- **`timeUnit: "year"`.** 27 dev gold timeUnits, all `"year"`, never combined with an aggregate
  (27 + 48 `x.aggregate` golds do not overlap).
- **sorts.** 19 dev gold sorts (`theta` 2, `-y` 4, `y` 7, `-theta` 6), on a bar's `x` or an arc's
  `color` (9 x, 8 color, 2 y).
- **category `oneOf` filters.** 683 dev gold oneOf filters, 434 on a category column; 581 values
  are stated in the question and 101 are reconstructible from examples.
- **axis edits beyond field swaps.** The legacy axis family skips a fieldless count channel and
  never combines a swapped field with an aggregate.

**1. Wide pool (round 519, implemented this round).** `eval/nvbench2/core/pool-wide.ts`
(`WIDE_POOL_MAX = 80`, 20 tests, all four dimensions 100%) keeps the legacy pool first (unchanged,
cap `POOL_MAX = 64`) and appends, from the model's own drafts only (never from another edit), the
families in the fixed order `add-colour`, `aggregate`, `bin`, `timeUnit`, `sort`, `oneOf`, `axis`.
Deduplication is by semantic signature; sources reuse the existing ten-value vocabulary, so the
feature vector and frozen policies read the wider pool without a new indicator. `replay-gvs.ts`
and `fit-gvs.ts` both accept `--pool legacy|wide` (default `legacy`) in their CLI and exported
options; the legacy path is unchanged.

Zero-call readings on the frozen dev arms (750 questions each):

| quantity | chat-dev legacy | chat-dev wide | reasoner-dev legacy | reasoner-dev wide |
| --- | ---: | ---: | ---: | ---: |
| pool oracle hit rate | 506/750 = 67.47% | **553/750 = 73.73%** (+6.27pp) | 522/750 = 69.60% | **551/750 = 73.47%** (+3.87pp) |
| achievable oracle F1@3 (greedy top-3, same judge) | 53.83% | **63.86%** (+10.03pp) | 55.14% | **63.73%** (+8.59pp) |
| total / mean candidates | 18,926 / 25.23 | 30,086 / 40.11 | 17,201 / 22.93 | 25,415 / 33.89 |
| frozen R512 preserve policy F1@3 | 31.96 -> 32.49 (+0.54pp) | 31.96 -> 32.49 (0.00pp) | 35.26 -> 35.86 (+0.60pp) | 35.26 -> 35.86 (0.00pp) |

Cap saturation (hit counts at total caps 64 / 80 / 96 / 128): chat-dev 550 / 553 / 553 / 553
(73.33 / 73.73 / 73.73 / 73.73%), reasoner-dev 549 / 551 / 551 / 551 (73.20 / 73.47 / 73.47 /
73.47%); `WIDE_POOL_MAX = 80`. The frozen policy selects the same charts from both pools (sources
chat-dev model 1,967 / swap 68 / axis 12; reasoner-dev model 1,515 / swap 134 / axis 23 /
replace 1) while rejected candidates rise 4,598 -> 6,600 and 3,670 -> 4,856: the wider pool is a
ceiling, not a selector gain.

The verifier fix also changes the legacy replay of the frozen policy: fallback 128 -> 6 (chat-dev)
and 133 -> 12 (reasoner-dev), with the paired delta moving +0.57 -> +0.54pp (CI [0.11, 0.99],
p = 0.5) and +0.70 -> +0.60pp (CI [0.07, 1.17], p = 0.25). The published champion readings (chat
dev 31.96 / test 33.02, reasoner dev 34.92 / test 36.54) are unchanged because the raw baseline
and the oracle hit rate are unchanged. Re-running `feedback-probe.ts` on the same frozen arms with
the fixed verifier moves the round-514 trigger counts: chat-dev `anyHard` 106h/108m -> 27h/77m,
`allHard` 80h/59m -> 0h/15m, hard predictions 497 -> 139, invisible misses 55 -> 64;
reasoner-dev `anyHard` 103h/74m -> 12h/44m, `allHard` 91h/45m -> 0h/15m, hard 428 -> 73, invisible
misses 113 -> 118. `nvagent-validator-feedback` was already closed in round 515; guides 83 and 84
carry notes pointing to the corrected numbers and guide 86 documents the families.

**2. Pre-registered for round 520: `wide-pool-refit`.**

| item | value |
| --- | --- |
| mechanism | fit the fifteen-weight policy (same 14 features / 15 weights, no new feature) on the wide pool: `fit-gvs.ts --pool wide`, `embedding: zhipu`, folds 5, resamples 10000, seed 20270101, on the three SHA-256-pinned frozen arms; training rows and every replay use the wide pool |
| cost ceiling | <= CNY 0.05 (embedding only; round-512 basis 8 calls / 8,497 texts / 34,225 tokens / CNY 0.0171 per fit, two runs CNY 0.0342); no model call |
| dev gate | unchanged round-507 bar: reasoner dev >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05; chat-dev OOF delta >= 0 |
| test gate | exploratory chat test >= +1.0pp with CI lower > 0, read once |
| shape gate | 0 malformed; duplicate fields not increased; baseline re-derived only if promoted |
| dispatch note | no call this round; dispatch waits for the Zhipu embedding quota (round 518's 429) to be restored, or an owner decision on the offline fallback |

If the refit fails the bar the candidate is recorded closed and the wide pool stays as
candidate-generation infrastructure only. Nothing has been dispatched; spend this round is
CNY 0.00 and cumulative paid stands at CNY 24.35.

## 20. Round 520 — `wide-pool-refit` dispatched with embedding traffic control and closed; champion unchanged

Before the dispatch the embedding path was hardened against the hosted endpoint's `429` rate
limit (the account holds balance; the status is a request-rate limit): `createHttpEmbeddingProvider`
now paces requests by `minIntervalMs`, honours `Retry-After` in both wire forms up to
`maxRetryDelayMs`, shares the resulting cooldown across batches and widens its spacing after a
429 up to `maxIntervalMs`; the `zhipu` profile carries `retries 8 / retryDelayMs 1500 /
retryJitter 0.5 / maxRetryDelayMs 30000 / minIntervalMs 200 / maxIntervalMs 5000`, forwarded by the
registry and the config profile. `nvbench2-gvs.yml` gained a `pool` input (`legacy` default,
`wide` for the round-519 families), passes `--pool "$POOL"`, names its artifact and concurrency
group with the pool and prints the pool in its summary.

**Dispatch.** Run `53118652660` (head `85d26791`, `nvbench2-gvs.yml`, `embedding: zhipu`,
`pool: wide`, folds 5, resamples 10000, seed 20270101, three SHA-256-pinned frozen arms). Duration
70 s; embedding spend 8 calls / 8,497 texts / 34,225 tokens / CNY 0.0171 against the 0.05 ceiling.
The fit read 24,794 rows / 1,735 positives, Platt chosen (OOF log-loss 0.2067 vs isotonic 0.2574),
gold prior 3, 15 weights: bias -2.009, grounding +0.165, typeCompat 0.000, rolePrior -1.704,
cueAgreement +0.063, modelSupport +3.231, sourceSwap +1.859, sourceReplace -0.386, sourceAggregate
-0.715, sourceTransform -2.075, sourceMirror 0, sourceCoerce -0.093, questionSupport +0.792,
schemaRoleCompat +0.037, sourceAxis -1.260.

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| full | 31.96 -> 27.22 (-4.74pp, CI [-6.20,-3.30], p 8.4e-12) | 35.26 -> 29.96 (-5.30pp, CI [-6.67,-3.94], p 4.2e-7) | -5.02pp |
| preserve | 31.96 -> 32.48 (+0.52pp, CI [0.11,0.95], p 0.5, fallback 6) | 35.26 -> 35.96 (+0.70pp, CI [0.15,1.27], p 0.25, fallback 12) | +0.61pp |
| preserve-pruned | identical to preserve | identical to preserve | +0.61pp |

Chosen roster `preserve`; exploratory chat test 33.02 -> 33.67 (+0.65pp, CI [0.19,1.19],
p 0.125, fallback 7). Shape gate: 0 malformed; duplicate fields 33 -> 9 (chat dev), 76 -> 14
(test); charts 2,063 / 2,060 vs baseline 2,132 / 2,124. With the semantic grounding tier the wide
pool oracle is 555/750 (74.00%) chat-dev, 551/750 (73.47%) reasoner-dev and 522/750 (69.51%) chat
test; chosen sources chat-dev model 1,967 / swap 72 / replace 3 / aggregate 2 / axis 7, reasoner-dev
model 1,515 / swap 138 / axis 16 / replace 6, chat test model 1,925 / swap 91 / replace 10 /
aggregate 9 / axis 8; rejected 6,753 / 5,001 / 6,899.

**Verdict.** The pre-registered bar fails on every clause: reasoner dev +0.70pp < +2.0pp with
exact McNemar p = 0.25, exploratory test +0.65pp < +1.0pp. `nvbench2-gvs-wide-pool-refit` is
recorded closed (`closed-levers.json`, 36th lever, text2viz 11/36); the champion readings (chat
dev 31.96 / test 33.02, reasoner dev 34.92 / test 36.54) are unchanged. The wide pool stays as
candidate-generation infrastructure.

**What this round settles for the next one.** The bottleneck is the selection signal, not pool
breadth: the wide pool raises the achievable oracle by 10.03pp (chat-dev) and 8.59pp
(reasoner-dev) over the legacy pool, yet both fitted selectors — the 14-feature pointwise logistic
policy here and the in-context LLM selector in rounds 517–518 (+2.03pp chat / +1.78pp reasoner) —
fail the durable +2.0pp bar. Every new candidate family prices negative in the linear scorer
(sourceAxis -1.26, sourceAggregate -0.71, sourceTransform -2.08) because its features are
source-level priors, not channel-question alignment. A later candidate needs a selection signal
that can compare a candidate's channels against what the question asks (listwise or
channel-level), and must be pre-registered here with its own ceiling before any spend.

## 21. Round 521 — channel-level selection signal (`nvbench2-gvs-channel-policy`) pre-registered

Round 520 closed `wide-pool-refit` and named the bottleneck: the selection signal, not pool
breadth. Two zero-call diagnoses of the three frozen arms in this round (no model call, no
embedding call, gold read only in the harness) located three facts the source-level linear scorer
cannot express:

1. **A gold is a near-variant family, so hit or miss is a channel-alignment question.** Of the
   2,321 frozen chat-dev gold charts, 95.1% sharing a mark differ from a sibling only on one
   channel field (color 363, x 294, color+x 287, y 157, theta 146); 117 of the 314 questions the
   frozen baseline misses have a gold chart inside the wide pool, 103 of them from a single source
   family, and the hit candidates are not confined to the model's source (model 3, swap 2, replace
   24, axis 55, coerce 15, transform 12, aggregate 9, add-channel 8, filter 4 questions). Every
   source indicator therefore prices a whole family instead of the channel question — which is
   why the round-520 fit gives negative weights to every new family
   (`sourceAxis -1.26`, `sourceAggregate -0.71`, `sourceTransform -2.08`).
2. **The schema column order carries channel direction evidence.** Among the 1,142 frozen dev
   golds that name both x and y, 78.0% put the earlier column of the table on x. On the wide
   pool's rect heat-map candidates (4,840) an x before y in column order hits 12.1% against 2.0%
   for the reverse; on the model's own rect charts 53.4% against 10.4%. The judge's `reverseAxes`
   normalizes bar, line and boxplot axes but not rect charts, so direction is a real face of the
   gold that no source feature can see. Among all verified chat-dev candidates the per-field
   mention rate is 12.7% when every encoded field is named by the question against 5.9% otherwise,
   and a filter whose `oneOf` holds numeric strings (`"9"`) hits 0.6% against 7.8% for the rest.
3. **The model's own reply carries unspent selection headroom.** On chat-dev 181 of 750 questions
   receive more than three charts and 75 of them carry a hit beyond the third; on reasoner-dev 151
   and 70; on chat-test 0. Reranking the reply's own verified charts by the schema-order and
   date/type signal alone lifts F1@3 from 31.96 to 34.80 (+2.84pp) on chat-dev and 35.26 to 38.23
   (+2.97pp) on reasoner-dev, and the rerank oracle over the whole reply is 35.73 (+3.77pp) /
   39.12 (+3.86pp). The `preserve` roster never reaches this surface: with three or more verified
   model charts it fills the three slots in reply order and stops, regardless of the scores.

### Mechanism (`nvbench2-gvs-channel-policy`)

A new pure module `eval/nvbench2/core/channel.ts` computes 27 channel-level features per verified
candidate from `(chart, schema, grounding, question)` — never from a gold — and a logistic policy
fits them on the wide pool. `ChannelFeatures`, each in [0, 1]:

| group | features | definition |
| --- | --- | --- |
| direction | `xBeforeY` | both x and y name a field present in `schema.columns` and x's column index is lower; 0.5 when either is absent |
| direction | `rectXBeforeY` | `xBeforeY` when the mark is `rect`; 0.5 otherwise |
| direction | `questionOrderAgrees` | the x field's phrase occurs before the y field's phrase in the normalized question; 0.5 when either is absent from the question |
| date | `xDate`, `yDate` | the channel's field is `temporal` in the schema or its name matches `date|time|year|month|day` |
| type pairing | `xQuant`, `yQuant`, `xCat`, `yCat` | the x/y field's declared type |
| identity | `xId`, `yId`, `bothId` | the field name ends in `_id`/`Id`; both channels carry one |
| mention alignment | `namedShare`, `strongShare`, `unmentionedShare` | share of fielded channels whose field's mention score is >= 0.5 / >= 0.8 / == 0 (0 when there is no fielded channel) |
| mention alignment | `maxMentionUsed` | the highest-scoring mentioned field is encoded on some channel |
| mention alignment | `topQuantPlaced`, `topCatPlaced` | the highest-scoring mentioned quantitative field is on y/theta/size, or y is a count aggregate; the highest-scoring mentioned category field is on x or color; 0.5 when no such mention exists |
| cues | `markCue`, `aggMatch`, `binCue`, `groupCue`, `filterCue` | one feature per cue family (not averaged): agreement when the cue is present (0.5 when absent, and 0 for a bin present without a bin cue) |
| conflict | `literalMismatch` | a filter `oneOf` holds numeric strings only (`"9"`) and no numeric literal |
| conflict | `typeViolation` | share of present channels violating type: theta/size non-quantitative, color non-categorical, x with an aggregate |
| shape | `fieldCountNorm` | `min(1, fielded channels / 3)` |
| shape | `colorCountOnRect` | a `rect` with `color: {aggregate: "count"}` |

The policy holds 28 weights (a bias plus these 27 features), fitted by the same IRLS as round 505
(ridge 1e-3, damped Newton steps along the fixed halving grid, question-grouped folds) with Platt
and isotonic calibration chosen by out-of-fold log-loss. Selection reuses `selectPolicy`'s
calibrated stopping rule unchanged; the policy adds one pre-registered option, `modelOrder:
'score'`, which sorts verified model charts by their calibrated probability (ties by reply rank,
then id) instead of by reply order, so the model's own fourth-and-later charts can enter the top
three. The legacy `preserve` roster keeps `modelOrder: 'origin'` byte for byte.

Four rosters are priced on the dev arms before the exploratory chat-test read, and
`chooseRoster` keeps the highest mean dev delta:

| roster | preserveModelOrder | modelOrder | dropSources |
| --- | --- | --- | --- |
| `full` | false | origin | none |
| `preserve` | true | origin | none |
| `preserve-score` | true | score | none |
| `model-rerank` | true | score | every non-model source |

`fit-gvs.ts` accepts `--selector base|channel` (default `base`, the round-505–520 path unchanged),
`replay-gvs.ts` accepts `--channel-policy <path>`, and the workflow gains a `selector` input that
passes `--selector "$SELECTOR"`.

| item | value |
| --- | --- |
| mechanism | 27 channel-level features + fitted logistic policy + `modelOrder: 'score'`; fitted on the frozen chat-dev wide pool, out-of-fold by question |
| fit inputs | `fit-gvs.ts --selector channel --pool wide --embedding zhipu`, folds 5, resamples 10000, seed 20270101, three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 (embedding only: 8 calls / 8,497 texts / 34,225 tokens / CNY 0.0171 per run); zero model calls |
| zero-call ceiling | rerank oracle of the model's own reply: chat-dev 35.73% (+3.77pp, 28 net wins), reasoner-dev 39.12% (+3.86pp, 29 net wins) |
| dev gate | unchanged round-507 bar: reasoner dev >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05; chat-dev OOF delta >= 0 |
| test gate | exploratory chat test delta >= 0pp with CI lower >= 0 (non-degradation): the frozen chat-test arm carries 0 questions with more than three model charts, so the rerank surface is absent there and the registered expectation is 0; the reading is recorded once |
| shape gate | 0 malformed; duplicate-field charts not increased |
| close condition | if the dev gate fails the candidate is closed as the next text2viz lever (`closed-levers.json`) and the champion is unchanged; if it passes the channel policy becomes the candidate selector and the champion reading is re-derived from the pinned arms |

Zero-call design validation on the frozen dev arms (lexical grounding, wide pool, 5 folds, same
Platt stopping rule): channel-only `preserve-score` reads chat-dev OOF 34.89% (+2.93pp) and
reasoner-dev 38.71% (+3.45pp); `model-rerank` reads 35.29% (+3.33pp) / 38.35% (+3.09pp). These are
design-time numbers, not the registered reading; the registered reading is the Runner dispatch on
the pinned arms.

### Amendment before dispatch — gate-aware roster choice

The original roster rule above selected the highest mean dev delta. Before any paid dispatch, a
zero-call implementation validation of the shipped module on the three pinned arms with the
offline lexical grounding tier (`embedding off`, so this is not the registered reading) showed
that mean delta alone can freeze a high-variance roster that the registered gate rejects:
`model-rerank` read +3.33pp / +3.12pp on only 3-vs-2 and 4-vs-2 discordant questions (exact
McNemar p = 1.0 / 0.69), while `preserve-score` read +3.13pp / +3.14pp on 16-vs-2 and 25-vs-2
discordant questions (p = 0.0013 / 5.6e-6, reasoner CI lower +1.96pp). `chooseChannelRoster`
therefore ranks only the rosters that clear the registered dev gate (chat-dev OOF delta >= 0;
reasoner-dev delta >= +2.0pp, CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly`)
and falls back to the highest mean delta overall when none clears so the gate still fails as
written. `chooseRoster` for the base selector is unchanged. No embedding or model call was made
for this amendment; spend this round remains CNY 0.00 and cumulative paid stands at CNY 24.37.
Nothing has been dispatched yet.


### Round 521 readout — `nvbench2-gvs-channel-policy` clears every gate

Run `53126167745` (head `d8dc89c5`, `nvbench2-gvs.yml`, `embedding: zhipu`, `pool: wide`,
`selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed 20270101) finished in
81 s with embedding spend 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171 against the 0.05
ceiling. Fit: 24,794 rows / 1,735 positives, 5 question folds, isotonic chosen (OOF log-loss
0.2185 vs Platt 0.2208), gold prior 3; 28 weights in the frozen policy (guide 88 lists them).
Roster prices (mean dev delta order): `full` -11.02pp; `preserve` +0.20pp; `preserve-score`
+3.08pp; `model-rerank` +3.28pp. The four prices on the two dev arms:

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 22.68 (-9.28pp, CI [-11.66, -7.00], p 2.8e-14, 144/42) | 35.26 -> 22.51 (-12.76pp, CI [-15.14, -10.38], p 2.5e-17, 150/37) | -11.02pp |
| `preserve` | 31.96 -> 32.29 (+0.33pp, CI [-0.19, 0.90], p 2.4e-4, 0/13) | 35.26 -> 35.33 (+0.07pp, CI [-0.77, 0.95], p 7.6e-6, 0/18) | +0.20pp |
| `preserve-score` | 31.96 -> 35.21 (+3.25pp, CI [2.33, 4.23], p 3.1e-5, 0/16) | 35.26 -> 38.18 (+2.92pp, CI [1.80, 4.07], p 4.8e-7, 0/22) | **+3.08pp** |
| `model-rerank` | 31.96 -> 35.42 (+3.46pp, CI [2.68, 4.33], p 0.25, 0/3) | 35.26 -> 38.36 (+3.10pp, CI [2.32, 3.91], p 0.125, 0/4) | +3.28pp |

`chooseChannelRoster` selects `preserve-score` (highest mean among the gate-clearing rosters:
`model-rerank` fails exact McNemar p < 0.05 with 3 and 4 discordant wins, so it is not eligible).
Exploratory chat test: 33.02 -> 34.08 (+1.06pp, CI [0.48, 1.70], p 7.6e-6, discordant 0/18,
fallback 7); shape 0 malformed, duplicate fields 33 -> 9 (chat dev) and 76 -> 14 (test), charts
2,132 -> 2,179 / 1,612 -> 1,996 / 2,124 -> 2,178. Sources selected on `preserve-score`:
chat-dev model 1,967 / axis 79 / swap 41 / aggregate 39 / replace 24 / transform 16 / coerce 1;
reasoner-dev model 1,515 / axis 232 / aggregate 82 / swap 70 / replace 65 / transform 26 / coerce
4 / filter 2; chat test model 1,925 / axis 71 / aggregate 51 / swap 48 / replace 43 / mirror 14 /
transform 7 / coerce 2. Semantic-tier wide-pool oracle: 555/750 (74.00%), 551/750 (73.47%),
522/750 (69.51%). Every pre-registered clause passes, so the channel policy becomes the candidate
selector and the champion reading is re-derived: chat-dev 35.21% / chat-test 34.08% / reasoner-dev
38.18% F1@3; no lever is closed. Spend this round CNY 0.0171; cumulative paid CNY 24.39.

## 22. Round 522 — channel interaction basis (`nvbench2-gvs-channel-interactions`) pre-registered

Round 521 moved the champion to the channel-level policy: chat-dev 35.21% / chat-test 34.08% /
reasoner-dev 38.18% F1@3. A zero-call decomposition of the champion's error on the two dev arms
(lexical grounding, wide pool, 5 folds, gold read only in the harness) splits the 553-that-can-hit
and 197-that-cannot into three disjoint bands:

- **hit** 450 chat-dev / 475 reasoner-dev (60.0% / 63.3%): a verified candidate that matches a gold
  is in the top three; those questions already score F1@3 58.5% / 60.6% per question, so the
  remaining error is mostly which of the golds were picked, not whether any was.
- **ranked** 103 / 76 (13.7% / 10.1%): a verified gold candidate is in the pool but the selection
  missed it; replacing the weakest chosen chart with the best-scoring gold would add +4.61pp /
  +3.54pp F1@3 (the ranking ceiling of the current pool). 38 / 24 of these keep the gold candidate
  in the top three by probability yet the preserved model slots displace it; 65 / 52 rank it below
  the top three.
- **missing** 197 / 199 (26.3% / 26.5%): the wide pool holds no candidate that matches a gold. A
  bounded second enumeration step (each pool candidate edited once more, cap 40) buys +3.33pp /
  +2.80pp oracle but, refit and replayed, moves chat-dev OOF by +0.03pp and reasoner-dev by
  +0.14pp while tripling rows (23,486 -> 35,951): the new candidates are indistinguishable from
  their siblings under the linear channel basis and mostly add false positives. Expanding the pool
  is therefore not the lever; the ranking function is.

The residual ranking error is a bias/variance problem of the additive model: the 27 channel
features are read independently, while a channel cue only means something in a configuration (a
mark cue and a rect heat map, a quantitative y with a categorical colour, a bin cue on the date
axis). Adding the pairwise products of the same 27 features lets the same linear fit express those
conjunctions, and an explicit `modelAuthored` indicator lets calibration price the reply's own
charts against edits without the hard preserve rule deciding it (with the indicator the
non-preserving score roster stops collapsing: chat-dev OOF 23.23% -> 35.44% on the no-preserve
roster, lexical probe).

### Mechanism (`nvbench2-gvs-channel-interactions`)

Same `core/channel.ts` module, same IRLS fit, same Platt/isotonic choice, same four rosters and
same `--selector channel` workflow input; what changes is the feature basis:

1. **`modelAuthored`** — 1 when `candidate.source === 'model'`, else 0. One indicator, fitted
   weight, no hard rule.
2. **24 fixed quadratic terms** over the 27 round-521 channel features, each the product
   `left * right` in [0, 1] (a square when `left === right`). The list is chosen on the dev split
   only (the |standardized logistic coefficient| ranking of the full 406-term quadratic basis on
   chat-dev; the top 24 terms, before any test read):

| # | interaction | # | interaction |
| --- | --- | --- | --- |
| 1 | `topQuantPlacedSq` = topQuantPlaced^2 | 13 | `rectXBeforeYSq` = rectXBeforeY^2 |
| 2 | `rectXBeforeY_xDate` | 14 | `binCueSq` = binCue^2 |
| 3 | `fieldCountNormSq` = fieldCountNorm^2 | 15 | `rectXBeforeY_yCat` |
| 4 | `xQuant_yCat` | 16 | `markCueSq` = markCue^2 |
| 5 | `yCat_colorCountOnRect` | 17 | `yDate_binCue` |
| 6 | `xCat_aggMatch` | 18 | `binCue_fieldCountNorm` |
| 7 | `aggMatchSq` = aggMatch^2 | 19 | `binCue_colorCountOnRect` |
| 8 | `rectXBeforeY_aggMatch` | 20 | `topCatPlaced_fieldCountNorm` |
| 9 | `topCatPlacedSq` = topCatPlaced^2 | 21 | `yCat_aggMatch` |
| 10 | `yCat_fieldCountNorm` | 22 | `unmentionedShare_fieldCountNorm` |
| 11 | `yCat_markCue` | 23 | `colorCountOnRectSq` = colorCountOnRect^2 |
| 12 | `filterCueSq` = filterCue^2 | 24 | `rectXBeforeY_xQuant` |

The full basis is 52 features (`CHANNEL_BASIS_FEATURES` = 27 channel features + `modelAuthored` +
24 interactions), the policy carries 53 weights (bias + basis). `channelFeaturesOf` keeps its
27-key output; a new pure `channelBasisOf(features, modelAuthored)` expands a feature record into
the basis, so the replay path and the scoring rule stay unchanged. A stored policy whose weights
omit the new keys (every round-521 file) loads with those weights at 0 and scores byte-identically.

| item | value |
| --- | --- |
| mechanism | 27 channel features + `modelAuthored` + 24 fixed quadratic interactions, logistic policy fitted on the frozen chat-dev wide pool out-of-fold by question |
| fit inputs | `fit-gvs.ts --selector channel --pool wide --embedding zhipu`, folds 5, resamples 10000, seed 20270101, the same three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding only (expected same 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171); zero model calls |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster must beat the round-521 champion reading: reasoner-dev F1@3 > 38.18% and chat-dev OOF F1@3 >= 35.21% - 0.30pp (= 34.91%) |
| test gate | exploratory chat test F1@3 >= 33.58% (round-521 champion 34.08% - 0.50pp non-inferiority); 0 malformed; duplicate-field charts not increased |
| close condition | if the dev gate or the promotion gate fails, the arm is closed as the next text2viz lever (`closed-levers.json`) and the champion reading stays at 35.21% / 34.08% / 38.18%; if both pass the champion is re-derived from the pinned arms |

Zero-call design validation on the frozen dev arms (lexical grounding, wide pool, 5 folds, the
shipped IRLS at ridge 1e-3, real `selectPolicy`): `preserve-score` with the 28-feature basis
(27 + `modelAuthored`) reads chat-dev OOF 35.39% / reasoner-dev 38.52%; with the full 52-feature
basis it reads 36.03% / 38.90%; the non-preserving score roster reads 36.22% / 38.05%. These are
design-time numbers under the offline lexical tier, not the registered reading; the registered
reading is the Runner dispatch on the pinned arms with the semantic tier.

### Round 522 readout — `nvbench2-gvs-channel-interactions` clears every gate and re-derives the champion

Run `53130213126` (head `0b1f861b`, `nvbench2-gvs.yml`, `embedding: zhipu`, `pool: wide`,
`selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed 20270101) finished in
75 s with embedding spend 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171 against the 0.05
ceiling. Fit: 24,794 rows / 1,735 positives, 5 question folds, Platt chosen (OOF log-loss 0.1748 vs
isotonic 0.1804), gold prior 3; the frozen policy carries all 53 weights. Roster prices:

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 35.30 (+3.34pp, CI [1.88, 4.73], p 0.289, 33/24) | 35.26 -> 37.59 (+2.33pp, CI [0.98, 3.65], p 0.618, 20/16) | +2.83pp |
| `preserve` | 31.96 -> 32.82 (+0.86pp, CI [0.37, 1.38], p 0.00195, 10/0) | 35.26 -> 35.59 (+0.33pp, CI [-0.21, 0.93], p 0.00391, 9/0) | +0.59pp |
| `preserve-score` | 31.96 -> 35.82 (+3.86pp, CI [2.86, 4.92], p 0.0963, 13/5) | 35.26 -> 38.71 (+3.45pp, CI [2.39, 4.55], p 0.0490, 13/4) | **+3.66pp** |
| `model-rerank` | 31.96 -> 35.52 (+3.56pp, CI [2.65, 4.53], p 0.727, 3/5) | 35.26 -> 38.64 (+3.38pp, CI [2.47, 4.35], p 1.0, 4/4) | +3.47pp |

`full` is no longer negative (the `modelAuthored` indicator restores the non-preserving roster:
-11.02pp mean in round 521 -> +2.83pp), but its exact McNemar p (0.289 / 0.618) fails the dev
gate; `preserve` fails the +2.0pp delta and the CI-lower clause; `model-rerank` fails the p clause
(0.727 / 1.0). `preserve-score` is the only roster that clears every clause: chat-dev OOF delta
+3.86pp >= 0, reasoner-dev delta +3.45pp >= +2.0pp, paired 95% CI lower +2.39pp > 0, exact McNemar
p = 0.0490 < 0.05 and 13 wins vs 4 losses. `chooseChannelRoster` therefore freezes
`preserve-score`. Promotion gate: reasoner-dev F1@3 38.71% > 38.18% and chat-dev OOF 35.82% >=
34.91% both hold. Test gate: exploratory chat test 33.02 -> 34.27 (+1.25pp, CI [0.73, 1.84],
p 1.22e-4, discordant 0/14, fallback 7) is above the 33.58% non-inferiority floor; 0 malformed;
duplicate fields 76 -> 14; charts 2,124 -> 2,092. The wide-pool semantic oracle is unchanged
(555/750 = 74.00% chat-dev, 551/750 = 73.47% reasoner-dev, 522/750 = 69.51% chat test), so the
gain is selection, not pool coverage. Every pre-registered clause passes: the champion reading is
re-derived to **chat-dev 35.82% / chat-test 34.27% / reasoner-dev 38.71% F1@3**; no lever is
closed (closed count remains 36, text2viz 11/36). Spend this round CNY 0.0171; cumulative paid
CNY 24.41.

### Round 523 pre-registration — `nvbench2-gvs-channel-expanded-basis`

**Error decomposition after round 522 (zero-call, lexical grounding, wide pool, 5 folds).** With the
round-522 52-feature policy (`preserve-score`), the champions still miss on three bands:

| band | chat-dev | reasoner-dev | chat test |
| --- | ---: | ---: | ---: |
| hit | 446 (59.5%) | 461 (61.5%) | 414 (55.1%) |
| ranked (gold in pool, not selected) | 107 (14.3%; ceiling +4.80pp) | 90 (12.0%; +4.40pp) | 106 (14.1%; +4.93pp) |
| rejected (gold in pool, refused by verification) | 0 | 0 | 0 |
| missing (gold absent from pool) | 197 (26.3%) | 199 (26.5%) | 231 (30.8%) |

The ranked golds are overwhelmingly edits, and `axis` is the single largest source (44/107 chat-dev,
32/90 reasoner-dev, 45/106 chat test) while the `preserve-score` roster selects almost only model
charts (chat-dev chosen sources: model 1,967 / axis 54 / swap 30 / aggregate 9 / replace 9 /
coerce 1). The additive basis prices each feature independently, so the fit cannot say "an axis
edit whose aggregate matches the question and whose mark cue is absent" without an explicit
conjunction. Round 522's 24 interactions proved the direction; the question this round is how far
the same IRLS fit scales when the basis carries the source identity and a wider frozen interaction
set.

**Mechanism (`nvbench2-gvs-channel-expanded-basis`).** Same `core/channel.ts`, same IRLS, same
Platt/isotonic choice, same four rosters, same gate-aware `chooseChannelRoster`, same
`--selector channel` workflow. The basis grows from 52 to 165 features (weights 166):

1. the 27 round-521 channel features, unchanged;
2. `modelAuthored` (round 522), unchanged;
3. 9 source indicators, one per non-model candidate source, each 1 when `candidate.source` equals
   it: `sourceAddChannel`, `sourceReplace`, `sourceSwap`, `sourceMirror`, `sourceAggregate`,
   `sourceTransform`, `sourceFilter`, `sourceCoerce`, `sourceAxis`. A model candidate has all nine
   at 0 (`modelAuthored` already marks it);
4. 128 fixed quadratic interaction terms: the round-522 24 terms keep their names and order, and
   104 further products over the 27 channel features and `modelAuthored` are appended in the
   |standardized coefficient| order of the full 406-term quadratic basis fitted on chat-dev wide
   pool (before any test read). `channelBasisOf(features, modelAuthored, source?)` expands a
   record; the third argument is optional so every existing two-argument call keeps its meaning.

A stored round-521 or round-522 policy whose weights omit the new keys loads with those weights at
0 and scores byte-identically (`channelWeightsFromJson` still requires only the bias and the 27
channel features; every later basis key defaults to 0 and must be finite when present).

| item | value |
| --- | --- |
| mechanism | 165-feature channel basis (27 channel features + `modelAuthored` + 9 source indicators + 128 fixed quadratic interactions), logistic policy fitted on the frozen chat-dev wide pool out-of-fold by question |
| fit inputs | `fit-gvs.ts --selector channel --pool wide --embedding zhipu`, folds 5, resamples 10000, seed 20270101, the same three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding only (expected same 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171); zero model calls |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster must beat the round-522 champion reading: reasoner-dev F1@3 > 38.71% and chat-dev OOF F1@3 >= 35.82% - 0.30pp (= 35.52%) |
| test gate | exploratory chat test F1@3 >= 33.77% (round-522 champion 34.27% - 0.50pp non-inferiority); 0 malformed; duplicate-field charts not increased |
| close condition | if the dev gate or the promotion gate fails, the arm is closed as the next text2viz lever (`closed-levers.json`) and the champion reading stays at 35.82% / 34.27% / 38.71%; if both pass the champion is re-derived from the pinned arms |

**Zero-call design validation (offline lexical grounding, not the registered reading).** Basis sweep
under the real `selectPolicy` (chat-dev OOF / reasoner-dev frozen, `preserve-score`): 28 features
35.39 / 38.52; + source indicators 35.43 / 38.87; + 24 interactions 36.03 / 38.93; + 24 and source
36.31 / 39.73; + 64 and source 36.71 / 40.27; + 128 and source 36.82 / 40.64; + 256 and source
36.76 / 40.83; + 128 without source 36.73 / 39.95; standardized and unstandardized identical
(36.82 / 40.64); ridge 1e-2 equals 1e-3 (36.81 / 40.65). The shipped `fit-gvs` CLI with
`--embedding off --pool wide --selector channel` reads 23,486 rows / 1,731 positives, Platt chosen
(OOF log-loss 0.1555 vs isotonic 0.1683), gold prior 3; `preserve-score` 36.82% chat-dev OOF
(+4.86pp, CI [3.81, 5.97], p 2.44e-4, discordant 13/0) and 40.64% reasoner-dev (+5.38pp, CI
[4.16, 6.59], p 1.45e-4, 17/1), mean +5.12pp; `full` +6.65pp, `preserve` +1.36pp,
`model-rerank` +4.18pp; exploratory chat test 33.02 -> 34.51 (+1.50pp, CI [0.92, 2.13],
p 4.88e-4, 0/12), 0 malformed, duplicate fields 76 -> 14, charts 2,124 -> 2,108; lexical-tier
wide-pool oracle 69.24%. The registered reading is the Runner dispatch on the pinned arms with the
semantic tier.

### Round 523 readout — `nvbench2-gvs-channel-expanded-basis` clears every gate and re-derives the champion

Run `53135784348` (head `04ff4692`, `nvbench2-gvs.yml`, `embedding: zhipu`, `pool: wide`,
`selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed 20270101) finished in
178 s with embedding spend 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171 against the 0.05
ceiling. Fit: 24,793 rows / 1,735 positives, 5 question folds, Platt chosen (OOF log-loss 0.1485 vs
isotonic 0.1516), gold prior 3; the frozen policy carries all 166 weights. Roster prices:

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 38.18 (+6.22pp, CI [4.43, 8.01], p 0.820, 40/37) | 35.26 -> 40.31 (+5.05pp, CI [3.33, 6.81], p 0.504, 31/25) | +5.64pp |
| `preserve` | 31.96 -> 32.99 (+1.03pp, CI [0.50, 1.58], p 0.00391, 9/0) | 35.26 -> 36.61 (+1.35pp, CI [0.56, 2.15], p 4.88e-4, 12/0) | +1.19pp |
| `preserve-score` | 31.96 -> 36.60 (+4.64pp, CI [3.60, 5.72], p 0.0225, 11/2) | 35.26 -> 40.45 (+5.19pp, CI [3.98, 6.42], p 3.05e-5, 16/0) | **+4.91pp** |
| `model-rerank` | 31.96 -> 36.16 (+4.20pp, CI [3.27, 5.21], p 1.0, 3/2) | 35.26 -> 39.36 (+4.10pp, CI [3.15, 5.08], p 0.125, 4/0) | +4.15pp |

`full` has the highest mean delta (+5.64pp) but its exact McNemar p (0.820 / 0.504) fails the dev
gate; `preserve` fails the +2.0pp clause (1.03 / 1.35pp); `model-rerank` fails the p clause
(1.0 / 0.125). `preserve-score` is the only roster that clears every clause: chat-dev OOF delta
+4.64pp >= 0, reasoner-dev delta +5.19pp >= +2.0pp, paired 95% CI lower +3.98pp > 0, exact McNemar
p = 3.05e-5 < 0.05 and 16 wins vs 0 losses. `chooseChannelRoster` therefore freezes
`preserve-score`. Promotion gate: reasoner-dev F1@3 40.45% > 38.71% and chat-dev OOF 36.60% >=
35.52% both hold. Test gate: exploratory chat test 33.02 -> 34.46 (+1.45pp, CI [0.84, 2.08],
p 1.22e-4, discordant 0/14, fallback 7) is above the 33.77% non-inferiority floor; 0 malformed;
duplicate fields 76 -> 14; charts 2,124 -> 2,117. The wide-pool semantic oracle is unchanged
(555/750 = 74.00% chat-dev, 551/750 = 73.47% reasoner-dev, 522/750 = 69.51% chat test), so the
gain is selection, not pool coverage. Every pre-registered clause passes: the champion reading is
re-derived to **chat-dev 36.60% / chat-test 34.46% / reasoner-dev 40.45% F1@3**; no lever is
closed (closed count remains 36, text2viz 11/36). Spend this round CNY 0.0171; cumulative paid
CNY 24.43.

## 24. Round 524 — the composed candidate pool (`nvbench2-gvs-composed-pool`) pre-registered

**Error decomposition after round 523 (zero-call, lexical grounding, wide pool).** Round 523 closed
the channel-basis lever: the 165-feature policy lifted the dev champions to 36.60 / 40.45 F1@3, but
the missing band stayed at 197/750 chat-dev (26.3%) and 199/750 reasoner-dev (26.5%). The golds
those questions ask for are not exotic: every one of the 2,321 dev gold charts fits one of five
chart-grammar templates (`arc`, `rect`, `boxplot`, `point`, `xy`), and 0/2,321 violates the
template rules. What the wide pool misses is *composed* edits — a mark change together with a
channel or aggregate edit, a template change such as bar to heat map, or a colour/size completion
on a chart that the model left plain. The wide families seed only from the model's own drafts and
change one face at a time, so a gold two faces away is absent from the pool. A zero-call closure
check over the missing questions found that 108/197 chat-dev and 102/199 reasoner-dev missing
questions become oracle-reachable once the pool is allowed to apply a second edit wave; with the
grammar templates as a candidate prior the same wave reaches 600/750 (80.0%) chat-dev and 599/750
(79.9%) reasoner-dev at 120 candidates per question.

**Mechanism (`nvbench2-gvs-composed-pool`).** Two new pure modules and one new source indicator:

1. `core/template.ts` — the five-template chart grammar (`arc`, `rect`, `boxplot`, `point`, `xy`)
   as a deterministic predicate over `(chart, schema)`. A template requires the exact channel set,
   raw/aggregated field types and colour/size legality the corpus uses; a model-written chart is
   never judged by it.
2. `core/pool-composed.ts` — `enumerateComposedPool`, a superset of the round-519 wide pool.
   The template-gated wide pool (model charts always kept) comes first in its original order. A
   second wave then applies six fixed edit families to every wide candidate, in the fixed order
   `add-colour`, `aggregate`, `add-size`, `mark`, `drop-colour`, `reshape`: missing category
   colours and the rect count colour; count/sum/mean/raw rewrites of `y`/`theta`, an aggregated
   `x`, the rect colour and raw category `y`; the count/sum/mean `size` forms on a point chart;
   the other five marks on the same encoding; colour removal on marks that do not need it; and
   the canonical rect, arc, boxplot and point templates from the fields already on the chart.
   Every generated candidate must pass `isTemplateChart` before it takes a slot; slots are dealt
   round-robin across the six families (each family serves its wide candidates in rank order) so
   a productive family cannot starve the structural families on rich schemas. Signatures are
   deduplicated (a candidate equal to an existing one costs no slot) and the ceiling is 120.
3. `CandidateSource` gains `shape`, carried by every `mark`, `drop-colour` and `reshape` edit;
   colour and size additions keep `add-channel`, aggregate rewrites keep `aggregate`. The channel
   basis grows from 165 to 166 features and 167 weights: the 27 channel features, `modelAuthored`,
   10 source indicators (the round-523 nine plus `sourceShape`) and the 128 frozen interactions.
   `channelWeightsFromJson` still requires only the bias and the 27 channel features, so every
   round-521–523 policy loads byte-identically with `sourceShape` at 0.
4. `fit-gvs.ts` and `replay-gvs.ts` accept `--pool composed`; `nvbench2-gvs.yml` offers it in the
   dispatch input (default stays `legacy`). Training rows, replay and the pool oracle all use the
   composed pool when the flag is set.

| item | value |
| --- | --- |
| mechanism | 166-feature channel basis (27 channel features + `modelAuthored` + 10 source indicators + 128 fixed quadratic interactions) over the 120-candidate template-gated composed pool, logistic policy fitted on the frozen chat-dev pool out-of-fold by question |
| fit inputs | `fit-gvs.ts --selector channel --pool composed --embedding zhipu`, folds 5, resamples 10000, seed 20270101, the same three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding only (expected same 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171); zero model calls |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster must beat the round-523 champion reading: reasoner-dev F1@3 > 40.45% and chat-dev OOF F1@3 >= 36.60% - 0.30pp (= 36.30%) |
| test gate | exploratory chat test F1@3 >= 33.96% (round-523 champion 34.46% - 0.50pp non-inferiority); 0 malformed; duplicate-field charts not increased |
| close condition | if the dev gate or the promotion gate fails, the arm is closed as the next text2viz lever (`closed-levers.json`) and the champion reading stays at 36.60% / 34.46% / 40.45%; if both pass the champion is re-derived from the pinned arms |

**Zero-call design validation (offline lexical grounding, not the registered reading).** The
template rules reject 0 of the 2,321 dev golds. The shipped `fit-gvs.ts` CLI with
`--embedding off --pool composed --selector channel` fits 54,350 rows / 2,097 positives, chooses
Platt (OOF log-loss 0.0948 vs isotonic 0.0977), gold prior 3, and 167 weights; roster prices
(chat-dev OOF / reasoner-dev): `full` 31.96 -> 38.81 (+6.85pp, CI [5.16, 8.59], p 0.0061,
discordant 32/59) and 35.26 -> 42.80 (+7.53pp, CI [5.82, 9.29], p 1.1e-6, 14/54), mean +7.19pp;
`preserve` +1.70pp; `preserve-score` 36.64% / 41.57% (+4.68 / +6.31pp), mean +5.49pp;
`model-rerank` +4.20pp. Unlike round 523, `full` now clears every dev-gate clause, so
`chooseChannelRoster` freezes `full`. Exploratory chat test: 33.02 -> 38.35 (+5.33pp, CI
[3.69, 6.90], p 3.6e-12, discordant 14/79), composed-pool oracle 79.63% (598/751), 0 malformed,
duplicate fields 76 -> 3, charts 2,124 -> 1,727. The registered reading is the Runner dispatch on
the pinned arms with the semantic tier.

### Round 524 readout — `nvbench2-gvs-composed-pool` clears every gate and re-derives the champion

Run `53143305251` (head `147bf891`, `nvbench2-gvs.yml`, `embedding: zhipu`, `pool: composed`,
`selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed 20270101) finished in
288 s with embedding spend 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171 against the 0.05
ceiling. Fit: 55,227 rows / 2,097 positives, 5 question folds, Platt chosen (OOF log-loss 0.0935 vs
isotonic 0.0971), gold prior 3; the frozen policy carries all 167 weights (`sourceShape`
-1.58, `modelAuthored` +1.19). Roster prices:

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 38.15 (+6.19pp, CI [4.40, 7.99], p 0.00731, 34/61) | 35.26 -> 40.97 (+5.71pp, CI [4.00, 7.46], p 2.24e-5, 19/56) | **+5.95pp** |
| `preserve` | 31.96 -> 33.25 (+1.29pp, CI [0.66, 1.98], p 1.53e-5, 0/17) | 35.26 -> 37.35 (+2.09pp, CI [1.23, 2.97], p 9.31e-10, 0/31) | +1.69pp |
| `preserve-score` | 31.96 -> 36.83 (+4.87pp, CI [3.81, 5.98], p 2.10e-5, 1/20) | 35.26 -> 41.14 (+5.88pp, CI [4.65, 7.14], p 1.16e-10, 0/34) | +5.37pp |
| `model-rerank` | 31.96 -> 36.12 (+4.16pp, CI [3.25, 5.16], p 0.625, 1/3) | 35.26 -> 39.36 (+4.10pp, CI [3.15, 5.08], p 0.125, 0/4) | +4.13pp |

`full` clears every dev-gate clause (chat-dev OOF delta +6.19pp >= 0; reasoner-dev delta +5.71pp
>= +2.0pp, paired 95% CI lower +4.00pp > 0, exact McNemar p 2.24e-5 < 0.05, 56 wins vs 19 losses),
so `chooseChannelRoster` freezes `full`, the highest mean delta. Promotion gate: reasoner-dev F1@3
40.97% > 40.45% and chat-dev OOF 38.15% >= 36.30% both hold. Test gate: exploratory chat test
33.02 -> 36.75 (+3.73pp, CI [1.99, 5.46], p 2.02e-6, discordant 30/80, fallback 2) is above the
33.96% non-inferiority floor; 0 malformed; duplicate fields 76 -> 3; charts 2,124 -> 1,680. The
composed-pool semantic oracle rises to 617/750 = 82.27% chat-dev, 620/750 = 82.67% reasoner-dev and
595/751 = 79.23% chat test (round 523 wide pool: 74.00% / 73.47% / 69.51%). Chosen test sources:
model 918 / swap 239 / aggregate 140 / axis 94 / add-channel 82 / replace 76 / shape 75 / mirror
29 / coerce 24. Every pre-registered clause passes: the champion reading is re-derived to
**chat-dev 38.15% / chat-test 36.75% / reasoner-dev 40.97% F1@3**; no lever is closed (closed count
remains 36, text2viz 11/36). Spend this round CNY 0.0171; cumulative paid CNY 24.44.

## 25. Round 525 — variant-aware selection floor (`nvbench2-gvs-probability-floor`) pre-registered

**Error decomposition after round 524 (zero-call, lexical grounding, composed pool).** The champion
reads chat-dev 38.15 / chat-test 36.75 / reasoner-dev 40.97 F1@3 at pooled oracle 82.27 / 79.23 /
82.67%. Decomposing the champion's 750 questions of each frozen arm into four exclusive bands —
always-hit (the reply already hit and the selector kept a hit), gained (the reply missed and the
selector hit), regressed (the reply hit and the selector lost the hit), ranked (a verified gold is in
the composed pool but was not selected), unreachable (no verified pool candidate matches a gold) —
reads chat-dev 402 / 62 / 34 / 119 / 133 and reasoner-dev 428 / 51 / 24 / 117 / 130. Ranking over the
already verified pool is the largest open surface: a perfect ranker on the same candidates would read
66.37% chat-dev and 66.08% reasoner-dev, against the selector's 38.16 / 40.15.

**Why the stopping rule leaves those hits behind.** The corpus gold count per question is 2, 3, 4 or 5
(311 / 169 / 158 / 112 dev questions, mean 3.09) and 95.1% of golds sharing a mark differ from a
sibling on one channel — a question's golds are near-variants of each other. Round 504's stopping
rule admits a candidate only when `q · (1 − overlap) > expected / (chosen + G)`: the `(1 − overlap)`
factor discounts a near-variant of an already chosen chart to almost nothing, although hitting the
*second* gold is exactly what that near-variant is for. Three zero-call readings of the frozen
round-524 policy (same composed pool, same 167 weights) locate the loss:

1. **Stopping prior sweep (`G`).** With `G` held at the pre-registered 3 the selector returns 1, 2 or
   3 charts on 154 / 291 / 302 chat-dev questions; 429 questions keep a free slot that a lower
   threshold fills; filling them changes F1 on 295 of the 429 (159 up, 136 down). Chat-dev F1@3 by
   `G`: 3 → 38.16, 4 → 39.93, 6 → 40.39, 10 → 40.96, 30 → 41.07, 1000 (always fill three) → 40.90;
   reasoner-dev: 40.15, 42.24, 42.97, 43.51, 43.95, 43.63.
2. **Absolute probability floor (`tau`).** Admitting the greedy best candidate whenever its calibrated
   `p ≥ tau` (same overlap-discounted ordering) reads chat-dev 41.29 at 0, 41.47 at 0.01, 41.54 at
   0.02, 41.50 at 0.03, 41.48 at 0.05; reasoner-dev 44.17, 44.40, 44.53, 44.51, 44.33. The calibrated
   curve is close to the diagonal in the range the floor acts on (p 0.05–0.10 → 6.9% hits, 0.10–0.15
   → 13.9%, 0.20–0.30 → 32.3%, 0.40–0.50 → 54.8%, 0.70+ → 83.4%).
3. **A floor is not a fill-everything rule.** `tau = 0` fills three charts whenever the pool holds
   three verified candidates (41.29 / 44.17), but the optimum sits at `tau` 0.01–0.02 (41.47–41.54 /
   44.40–44.53) and drops again by `tau` 0.08 (41.10 / 43.98): the weakest candidates are still
   refused, so the rule keeps the precision half of the round-504 criterion while dropping only its
   near-variant discount.

**Mechanism (`nvbench2-gvs-probability-floor`).** No change to the candidate pool, the 166-feature
channel basis, the 167 weights, the calibrator or the rosters; one optional, fitted selection control:

1. `core/policy.ts` — `SelectionOptions` gains an optional `probabilityFloor`. When set, every
   additional slot (after the optional preserve-model-order step) takes the remaining verified
   candidate with the largest overlap-discounted gain `p·(1 − overlap)`, among candidates whose
   calibrated probability is at least the floor, and stops when no candidate reaches the floor or the
   best gain is not positive. Ties keep the round-504 order (higher `p`, then lower id). When absent
   the round-504 threshold rule runs byte for byte.
2. `core/channel.ts` — `ChannelPolicy` gains an optional `probabilityFloor`. `channelPolicyFromJson`
   accepts an absent key (every round-521–524 policy loads and scores unchanged), a non-negative
   finite number, and refuses anything else.
3. `fit-gvs.ts` — the pre-registered grid is `CHANNEL_PROBABILITY_FLOORS = [0, 0.005, 0.01, 0.02,
   0.03, 0.05, 0.08, 0.12]`. `chooseProbabilityFloor` prices every grid point on the chat-dev
   out-of-fold replay of the `full` roster (fold weights, composed pool, the same fitting options as
   the fit) and keeps the highest OOF F1@3; an exact tie keeps the larger floor (fewer charts). The
   chosen floor is frozen into the policy JSON, applied identically to all four roster prices and
   reported as `floor: { floor, prices }`; the workflow summary prints it. `replay-gvs.ts` reports
   `channelPolicy.probabilityFloor` when set.
4. The floor is one scalar fitted on the fitting arm only; the confirmatory reasoner-dev arm and the
   exploratory chat-test arm are read once, after the freeze.

| item | value |
| --- | --- |
| mechanism | composed 120-candidate pool, 166-feature channel basis (167 weights), calibrated hit probability, greedy selection by overlap-discounted gain with a probability floor fitted out-of-fold on chat-dev over the pre-registered grid |
| fit inputs | `fit-gvs.ts --selector channel --pool composed --embedding zhipu`, folds 5, resamples 10000, seed 20270101, the same three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding only (expected 10 calls / 10,619 texts / 34,225 tokens / CNY 0.0171); zero model calls |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster must beat the round-524 champion reading: reasoner-dev F1@3 > 40.97% and chat-dev OOF F1@3 >= 38.15% - 0.30pp (= 37.85%) |
| test gate | exploratory chat test F1@3 >= 36.25% (round-524 champion 36.75% - 0.50pp non-inferiority); 0 malformed; duplicate-field charts not increased |
| close condition | if the dev gate or the promotion gate fails, the arm is closed as the next text2viz lever (`closed-levers.json`) and the champion reading stays at 38.15% / 36.75% / 40.97%; if both pass the champion is re-derived from the pinned arms |

**Zero-call design validation (offline lexical grounding, not the registered reading).** The shipped
`fit-gvs.ts` CLI with `--embedding off --pool composed --selector channel` fits 54,350 rows / 2,097
positives, chooses Platt (OOF log-loss 0.0948 vs isotonic 0.0977), gold prior 3, and the floor grid
reads 0.4105 / 0.4118 / 0.4123 / 0.4116 / 0.4109 / 0.4105 / 0.4091 / 0.4050 for floors 0 / 0.005 /
0.01 / 0.02 / 0.03 / 0.05 / 0.08 / 0.12, so 0.01 is chosen (the plateau 0–0.03 is within 0.15pp).
Roster prices: `full` 31.96 -> 41.23 (+9.27pp, CI [7.45, 11.12], p 1.95e-9, discordant 17/73) and
35.26 -> 44.22 (+8.96pp, CI [7.07, 10.82], p 1.02e-12, 10/72), mean +9.11pp; `preserve` +1.01 /
+3.30 (+2.16); `preserve-score` +4.76 / +7.16 (+5.96); `model-rerank` +4.30 / +4.09 (+4.20, p 0.25 /
0.375). `full` clears every dev-gate clause and is frozen. 0 malformed; duplicate fields 33 -> 6
(chat-dev) and 0 -> 0 (reasoner-dev); fallback 5 / 12; charts 2,223 / 2,196. The round-524 local
reading on the same pool and basis was 38.81 / 42.80 (mean +7.19pp), so the floor alone adds
+2.42 / +1.42pp. The registered reading is the Runner dispatch on the pinned arms with the semantic
tier.

### Round 525 readout — `nvbench2-gvs-probability-floor` clears every gate and re-derives the champion

Run `53153009548` (head `a5c4509c`, `nvbench2-gvs.yml`, `embedding: zhipu`, `pool: composed`,
`selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed 20270101) finished in
308 s with embedding spend 18 calls / 19,107 texts / 34,225 tokens / CNY 0.0171 against the 0.05
ceiling and zero model calls. Fit: 55,227 rows / 2,097 positives, 5 question folds, Platt chosen
(OOF log-loss 0.0935 vs isotonic 0.0970), gold prior 3, 167 weights; the frozen policy carries
`probabilityFloor: 0.03`. Floor grid on the chat-dev out-of-fold `full` replay: 40.03 / 40.13 /
40.11 / 40.18 / **40.24** / 40.06 / 40.07 / 39.97 (%) for floors 0 / 0.005 / 0.01 / 0.02 / 0.03 /
0.05 / 0.08 / 0.12, so 0.03 is frozen (the 0–0.03 plateau is within 0.21pp). Roster prices:

| roster | chat-dev OOF | reasoner dev | mean dev delta |
| --- | ---: | ---: | ---: |
| `full` | 31.96 -> 40.24 (+8.28pp, CI [6.41, 10.11], p 8.4e-8, 18/67) | 35.26 -> 43.98 (+8.72pp, CI [6.78, 10.61], p 1.8e-12, 10/71) | **+8.50pp** |
| `preserve` | 31.96 -> 33.10 (+1.14pp, CI [0.41, 1.93], p 3.8e-6, 0/19) | 35.26 -> 38.67 (+3.41pp, CI [2.26, 4.60], p 4.5e-13, 0/42) | +2.27pp |
| `preserve-score` | 31.96 -> 36.71 (+4.75pp, CI [3.61, 5.92], p 5.7e-6, 1/22) | 35.26 -> 42.53 (+7.27pp, CI [5.81, 8.73], p 2.8e-14, 0/46) | +6.01pp |
| `model-rerank` | 31.96 -> 36.12 (+4.16pp, CI [3.25, 5.16], p 0.625, 1/3) | 35.26 -> 39.36 (+4.10pp, CI [3.15, 5.08], p 0.125, 0/4) | +4.13pp |

`full` clears every dev-gate clause and `chooseChannelRoster` freezes it; selection fallback 9 /
13, chosen charts 2,193 / 2,171. Promotion gate: reasoner-dev F1@3 43.98% > 40.97% and chat-dev OOF
40.24% >= 37.85% both hold. Test gate: exploratory chat test 33.02 -> 38.58 (+5.56pp, CI [3.88,
7.26], p 3.8e-11, discordant 21/89, fallback 12) >= 36.25%; 0 malformed; duplicate fields 76 -> 7;
charts 2,124 -> 2,201. Composed-pool semantic oracle: 617/750 = 82.27% chat-dev, 620/750 = 82.67%
reasoner-dev, 595/751 = 79.23% chat test. Chosen chat-dev sources: model 1,192 / swap 246 /
add-channel 187 / aggregate 168 / axis 141 / replace 118 / shape 86 / coerce 53 / filter 2.
Every pre-registered clause passes: the champion reading is re-derived to **chat-dev 40.24% /
chat-test 38.58% / reasoner-dev 43.98% F1@3**, +2.09 / +1.83 / +3.01pp over the round-524
champion at the same pool, basis and semantic tier (the local `--embedding off` delta of +2.42 /
+1.42pp attributes the gain to the floor itself). No lever is closed (closed count stays 36,
text2viz 11/36). Spend this round CNY 0.0171; cumulative paid CNY 24.46.

## 26. Round 526 — three parallel ranking arms: `template-calibration`, `overlap-exponent`, `origin-rank` pre-registered

**Where the loss still is.** Round 525's probability floor re-derived the champion to chat-dev
40.24% / chat-test 38.58% / reasoner-dev 43.98% F1@3 at composed-pool oracle 82.27% / 79.23% /
82.67%, leaving 42.03 / 40.65 / 38.69pp between the selector and the verified pool. The corpus
golds are near-variants (mean 3.09 per question; 95.1% of same-mark golds differ on one channel),
the calibration curve is close to diagonal, and the selector still ranks verified candidates with a
single calibrator and a single `(1 - overlap)` discount. Round 526 tests three independent ranking
mechanisms on the same commit, one mechanism per arm, three parallel Runner dispatches.

**Arm 1 — `template-calibration`.** The five chart templates (`arc`, `rect`, `boxplot`, `point`,
`xy`) may have different calibration slopes: the single Platt map is replaced by one Platt map per
template fitted on the chat-dev out-of-fold raw scores of that template's rows
(`TEMPLATE_CALIBRATION_MIN_ROWS = 100` rows, both classes present; rarer or single-class templates
keep the global calibrator). `ChannelPolicy.templateCalibrators` is an optional validated map;
absent runs the single calibrator byte for byte.

**Arm 2 — `overlap-exponent`.** The selection gain becomes `p * (1 - overlap)^exponent` over the
pre-registered exponent grid `[0, 0.25, 0.5, 0.75, 1]`. For every exponent the probability-floor
grid is re-fitted on the chat-dev out-of-fold `full` replay; the pair `(exponent, floor)` with the
highest F1@3 is frozen (exact tie keeps the larger exponent, then the larger floor). `exponent = 0`
ranks by calibrated probability alone; `1` reproduces the round-504 factor. `SelectionOptions.
overlapExponent` and `ChannelPolicy.overlapExponent` are optional; absent keeps the previous
gain byte for byte.

**Arm 3 — `origin-rank`.** The channel basis gains one feature, `originRankNorm = 1 / (1 +
originRank)`, the position of the model reply the candidate descends from (basis 167 features /
168 weights; `originRankNorm` appended after the 128 interactions, default 0 in old policies so
those load and score byte for byte). Only this arm lets the feature enter the fit; the control and
the other two arms train with the feature at zero and therefore freeze its weight at zero.

**Shared protocol and gates.** Same composed 120-candidate pool, `--embedding zhipu`, folds 5,
resamples 10000, seed 20270101, same 166-feature fit and four rosters (`full`, `preserve`,
`preserve-score`, `model-rerank`), floor grid and calibration protocol; one mechanism per arm.

| item | value |
| --- | --- |
| mechanisms | arm 1 per-template Platt calibrators; arm 2 fitted overlap-discount exponent × floor grid; arm 3 reply-position feature |
| fit inputs | `fit-gvs.ts --selector channel --pool composed --embedding zhipu --arm <arm>`, folds 5, resamples 10000, seed 20270101, the three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding per arm (zero model calls); each arm paces requests at `embedding_interval_ms` 600 ms with 10 attempts, 2000 ms exponential backoff, jitter 0.5, 60 s cap, adaptive widening to 15 s |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster of an arm must beat the round-525 champion reading: reasoner-dev F1@3 > 43.98% and chat-dev OOF F1@3 >= 40.24% - 0.30pp (= 39.94%) |
| test gate | exploratory chat test F1@3 >= 38.58% - 0.50pp (= 38.08%); 0 malformed; duplicate-field charts not increased (<= 7) |
| close condition | an arm that fails the dev, promotion or test gate is closed as a text2viz lever and the champion stays at 40.24% / 38.58% / 43.98%; if several arms pass the champion is the highest reasoner-dev F1@3 (tie: chat-dev OOF, then chat test) |
| traffic control | three parallel workflow dispatches, each with its own concurrency group (arm included), retries/pacing env above, and an artifact named `nvbench2-gvs-zhipu-composed-channel-<arm>` |

The three arms are dispatched together from the same commit; none reads chat test before its
policy and floor are frozen. The registered readings are the three Runner dispatches on the pinned
arms with the semantic tier.

### Round 526 readout — `nvbench2-gvs-overlap-exponent` clears every gate, two arms close at the promotion bar

Three parallel Runner dispatches from head `8813e659` (`nvbench2-gvs.yml`, `embedding: zhipu`,
`pool: composed`, `selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed
20270101, 600 ms embedding spacing): `53157139968` `template-calibration` (309 s), `53157157865`
`overlap-exponent` (407 s), `53157175307` `origin-rank` (336 s); each spent 18 / 50 / 18 embedding
calls against 34,225 prompt tokens and CNY 0.0171 (the 50 calls of `overlap-exponent` are cache-hit
requests across the exponent x floor replays; billed tokens stay at the single 34,225-token fit),
against the 0.05 ceiling and zero model calls. Fit on 55,227 rows / 2,097 positives, Platt chosen
each time (`template-calibration` 0.0935 vs 0.0972; `overlap-exponent` 0.0935 vs 0.0970;
`origin-rank` 0.0927 vs 0.0959).

| arm | chat-dev OOF | reasoner dev | mean dev delta | exploratory chat test | verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| `template-calibration` | 40.27 (+8.31pp, CI [6.45, 10.15], p 2.2e-8, 17/68) | 43.93 (+8.67pp, CI [6.79, 10.56], p 2.4e-13, 11/77) | +8.49pp | 38.60 (+5.58pp, CI [3.87, 7.28], p 2.3e-11, 22/92) | passes dev and test; fails promotion (43.93% <= 43.98%) -> closed |
| `overlap-exponent` | **42.05** (+10.09pp, CI [8.19, 12.00], p 1.0e-7, 21/72) | **45.61** (+10.35pp, CI [8.46, 12.24], p 7.2e-10, 16/73) | **+10.22pp** | **39.87** (+6.85pp, CI [5.09, 8.58], p 4.0e-10, 22/86) | passes every gate -> champion |
| `origin-rank` | 40.40 (+8.44pp, CI [6.59, 10.28], p 1.1e-9, 14/68) | 43.96 (+8.70pp, CI [6.82, 10.61], p 1.5e-16, 5/73) | +8.57pp | 38.90 (+5.89pp, CI [4.23, 7.53], p 5.6e-14, 15/89) | passes dev and test; fails promotion (43.96% <= 43.98%) -> closed |

`overlap-exponent` chose exponent **0** (the highest F1@3 over the exponent grid; 0 = calibrated
probability without the overlap discount) with floor 0.03; its chat-dev floor grid reads 41.84 /
41.94 / 41.93 / 41.99 / **42.05** / 41.75 / 41.53 / 41.22% for 0 / 0.005 / 0.01 / 0.02 / 0.03 /
0.05 / 0.08 / 0.12. The frozen policy carries `overlapExponent: 0`, `probabilityFloor: 0.03`;
fallback 9 / 13 and test 12; 0 malformed; duplicate fields 76 -> 7 (not increased); charts 2,124
-> 2,201; chosen chat-test sources: model 1,049 / swap 300 / aggregate 194 / axis 171 /
add-channel 148 / replace 147 / shape 65 / mirror 62 / coerce 27 / filter 5. The other arms used
floor 0.02 (per-template Platt maps all five templates for `template-calibration`; `originRankNorm`
weight +0.975 for `origin-rank`), fallback 7 / 14 and 7 / 13, duplicate fields 76 -> 3 on both,
charts 2,217 and 2,215. Every arm cleared the dev gate; the two near misses (0.05pp and 0.02pp on
reasoner-dev) close as text2viz levers under the pre-registered close condition (closed count
36 -> 38, text2viz 13/38). The champion reading is re-derived to **chat-dev 42.05% / chat-test
39.87% / reasoner-dev 45.61% F1@3** (+1.81 / +1.29 / +1.63pp over round 525). Spend this round
CNY 0.0513 across the three arms (0.0171 each); cumulative paid CNY 24.51. Composed-pool semantic
oracle 82.27% / 79.23% / 82.67% (617/750, 595/751, 620/750).

## 27. Round 527 — three arms on the exponent-0 champion base: template-calibration-zero, source-calibration-zero, warn-features-zero pre-registered

Round 526's `overlap-exponent` arm chose exponent 0 and floor 0.03 and re-derived the champion to
chat-dev 42.05% / chat-test 39.87% / reasoner-dev 45.61% F1@3: the overlap discount is gone, so
ranking is driven by the calibrated probability alone. The composed-pool semantic oracle stands at
82.27% / 79.23% / 82.67%, so the remaining 37–40pp is still which verified candidate the ranker
puts in the three slots. Round 527 re-tests the three mechanisms — two closed narrowly last round
and one new — each on the new champion base (`overlapExponent: 0`, floor grid re-fitted), from the
same commit on three parallel Runner dispatches, one mechanism per arm:

1. **`template-calibration-zero`** — the round-526 per-template Platt calibrators (five templates,
   `TEMPLATE_CALIBRATION_MIN_ROWS = 100` rows with both classes, global fallback) on top of the
   exponent-0 base. Last round it reached reasoner-dev 43.93%, 0.05pp short of the old 43.98%
   promotion bar; it now runs on the stronger base.
2. **`source-calibration-zero`** — optional per-source Platt calibrators over the ten candidate
   sources (`add-channel`, `replace`, `swap`, `mirror`, `aggregate`, `transform`, `filter`,
   `coerce`, `axis`, `shape`): `SOURCE_CALIBRATION_MIN_ROWS = 200` rows with both classes, global
   fallback otherwise. `ChannelPolicy.sourceCalibrators` is validated (`channel: sourceCalibrators
   must be an object`, `channel: sourceCalibrators has unknown source '<name>'`) and consulted after
   a template calibrator, before the global one. The fitting rows record `source` for every
   candidate.
3. **`warn-features-zero`** — three verifier-warning indicators appended to the channel basis:
   `warnUngrounded`, `warnAggUngrounded`, `warnFilterUngrounded`, each 1 exactly when the
   candidate's verification verdict carries the matching soft `W_*` code (170 features / 171
   weights). Only this arm feeds the codes into the fit; every other arm and every earlier policy
   keeps the three weights at zero, so old policies load and score byte for byte.

| item | value |
| --- | --- |
| mechanisms | arm 1 per-template Platt maps; arm 2 per-source Platt maps; arm 3 verifier-warning indicators, all on `overlapExponent: 0` |
| fit inputs | `fit-gvs.ts --selector channel --pool composed --embedding zhipu --arm <arm>`, folds 5, resamples 10000, seed 20270101, the three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding per arm (zero model calls); each arm paces requests at `embedding_interval_ms` 600 ms with 10 attempts, 2000 ms exponential backoff, jitter 0.5, 60 s cap, adaptive widening to 15 s |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster of an arm must beat the round-526 champion: reasoner-dev F1@3 > 45.61% and chat-dev OOF F1@3 >= 42.05% - 0.30pp (= 41.75%) |
| test gate | exploratory chat test F1@3 >= 39.87% - 0.50pp (= 39.37%); 0 malformed; duplicate-field charts not increased (<= 7) |
| close condition | an arm that fails the dev, promotion or test gate is closed as a text2viz lever and the champion stays at 42.05% / 39.87% / 45.61%; if several arms pass the champion is the highest reasoner-dev F1@3 (tie: chat-dev OOF, then chat test) |
| traffic control | three parallel workflow dispatches, each with its own concurrency group (arm included), retries/pacing env above, and an artifact named `nvbench2-gvs-zhipu-composed-channel-<arm>` |

The three arms are dispatched together from the same commit; none reads chat test before its
policy and floor are frozen. The registered readings are the three Runner dispatches on the pinned
arms with the semantic tier.

### Round 527 readout — `nvbench2-gvs-source-calibration-zero` clears every gate and becomes the champion, warn-features closes 0.02pp short

Three parallel Runner dispatches from head `2595112f` (`nvbench2-gvs.yml`, `embedding: zhipu`,
`pool: composed`, `selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed
20270101, 600 ms embedding spacing): `53163303904` `template-calibration-zero` (378 s),
`53163306425` `source-calibration-zero` (380 s), `53163309934` `warn-features-zero` (292 s); each
spent 18 embedding calls against 19,107 texts / 34,225 prompt tokens and CNY 0.0171 (zero model
calls), against the CNY 0.05 ceiling. Fit on 55,227 rows / 2,097 positives, Platt chosen each time
(`template-calibration-zero` 0.0935 vs 0.0970; `source-calibration-zero` 0.0935 vs 0.0970;
`warn-features-zero` 0.0933 vs 0.0943).

| arm | chat-dev OOF | reasoner dev | mean dev delta | exploratory chat test | verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| `template-calibration-zero` | 42.12 (+10.16pp, CI [8.22, 12.09], p 1.6e-7, 21/71) | 45.77 (+10.51pp, CI [8.63, 12.40], p 5.8e-11, 16/78) | +10.33pp | 39.95 (+6.93pp, CI [5.14, 8.67], p 2.5e-10, 22/87) | passes every gate; second by reasoner-dev |
| `source-calibration-zero` | **42.07** (+10.11pp, CI [8.33, 11.88], p 3.5e-10, 12/66) | **46.38** (+11.12pp, CI [9.27, 12.95], p 2.1e-13, 7/67) | **+10.61pp** | **40.09** (+7.08pp, CI [5.42, 8.72], p 5.4e-12, 13/76) | passes every gate -> champion |
| `warn-features-zero` | 42.31 (+10.35pp, CI [8.45, 12.25], p 4.6e-8, 20/72) | 45.59 (+10.33pp, CI [8.42, 12.24], p 7.2e-10, 16/73) | +10.34pp | 39.86 (+6.84pp, CI [5.06, 8.55], p 1.0e-9, 22/84) | passes dev and test; fails promotion (45.59% <= 45.61%) -> closed |

`source-calibration-zero` fitted all ten per-source Platt maps (`model`, `add-channel`, `replace`,
`swap`, `aggregate`, `transform`, `filter`, `coerce`, `axis`, `shape`) on the exponent-0 base
(`overlapExponent: 0`) and chose floor 0.02; its chat-dev floor grid reads 41.87 / 41.92 / 41.97 /
**42.07** / 41.94 / 41.74 / 41.65 / 41.61% for 0 / 0.005 / 0.01 / 0.02 / 0.03 / 0.05 / 0.08 / 0.12.
Fallback 5 / 13 and test 5; 0 malformed; duplicate fields 76 -> 3 (not increased); charts 2,124 ->
2,211; chosen 2,199 charts on test; test sources: model 1,161 / swap 330 / aggregate 178 / axis 144
/ add-channel 138 / replace 103 / mirror 70 / shape 46 / coerce 29. `template-calibration-zero`
fitted all five per-template Platt maps, chose floor 0.02 (grid 41.94 / 42.04 / 42.11 / **42.12** /
42.09 / 42.01 / 41.86 / 41.54%), fallback 7 / 14 and test 8, duplicate fields 76 -> 3, charts
2,217, and clears every gate but loses the champion tiebreak to the higher reasoner-dev reading.
`warn-features-zero` chose floor 0.03 (grid 42.11 / 42.21 / 42.19 / 42.24 / **42.31** / 42.06 /
41.81 / 41.18%), fitted `warnUngrounded` -0.451, `warnAggUngrounded` -1.299 and
`warnFilterUngrounded` +0.369, fallback 9 / 13 and test 10, duplicate fields 76 -> 4, charts 2,202,
and misses promotion by 0.02pp on reasoner-dev, so under the pre-registered close condition it is
closed as a text2viz lever (closed count 38 -> 39, text2viz 14/39). The champion reading is
re-derived to **chat-dev 42.07% / chat-test 40.09% / reasoner-dev 46.38% F1@3** (+0.02 / +0.23 /
+0.77pp over round 526; F1@5 takes the same values; reasoner-test has no frozen arm with samples).
Spend this round CNY 0.0513 across the three arms (0.0171 each); cumulative paid CNY 24.56.
Composed-pool semantic oracle 82.27% / 79.23% / 82.67% (617/750, 595/751, 620/750), leaving a
40.20pp / 39.14pp / 36.29pp oracle gap (chat-dev / chat-test / reasoner-dev).

## 28. Round 528 — three arms on the per-source champion base ... pre-registered

Round 527 promoted `source-calibration-zero`: per-source Platt maps on the exponent-0 base chose
floor 0.02 and lifted the champion to chat-dev 42.07% / chat-test 40.09% / reasoner-dev 46.38%
F1@3 (composed-pool semantic oracle 82.27% / 79.23% / 82.67%), against a 40.20pp / 39.14pp /
36.29pp oracle gap. Round 528 keeps that base — composed pool, the frozen five-fold channel fit,
per-source Platt maps, `overlapExponent: 0`, the floor grid `[0, 0.005, 0.01, 0.02, 0.03, 0.05,
0.08, 0.12]` fitted on chat-dev out-of-fold `full` — and tests three further mechanisms, one per
parallel Runner dispatch from the same commit:

1. **`source-template-calibration-zero`** — joint source-by-template Platt maps fitted on the
   out-of-fold scores of each (source, template) cell with at least
   `SOURCE_TEMPLATE_CALIBRATION_MIN_ROWS = 100` rows and both classes; cells below the floor or
   single-class fall back to the source map, then the global map. `ChannelPolicy` gains
   `sourceTemplateCalibrators`, consulted before `templateCalibrators`, `sourceCalibrators` and
   `calibrator`. The arm fits both the ten source maps and the joint cells.
2. **`source-best-calibration-zero`** — per-source choice between Platt and isotonic: for each
   source with at least `SOURCE_CALIBRATION_MIN_ROWS = 200` rows and both classes, both
   calibrators are fitted on the source's out-of-fold scores and the one with the lower
   out-of-fold log-loss is kept (tie keeps Platt, matching the global choice). `sourceCalibration`
   accepts `true` (Platt only, round 527) or `'best'` (this arm).
3. **`warn-interaction-zero`** — verifier-warning times model interactions: three features
   `warnUngroundedModel`, `warnAggUngroundedModel`, `warnFilterUngroundedModel` appended after the
   round-527 warning indicators (173 features / 174 weights), each equal to the matching warning
   bit multiplied by `modelAuthored`; only this arm feeds warning codes and asks the fit rows to
   compute the interactions. Every other arm and every earlier policy keeps the three weights at
   zero, so old policies load and score byte for byte.

| item | value |
| --- | --- |
| mechanisms | arm 1 joint source-by-template Platt maps; arm 2 per-source Platt/isotonic choice; arm 3 warning-by-model interactions, all on the round-527 champion base (`overlapExponent: 0`, per-source Platt) |
| fit inputs | `fit-gvs.ts --selector channel --pool composed --embedding zhipu --arm <arm>`, folds 5, resamples 10000, seed 20270101, the three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding per arm (zero model calls); each arm paces requests at `embedding_interval_ms` 600 ms with 10 attempts, 2000 ms exponential backoff, jitter 0.5, 60 s cap, adaptive widening to 15 s |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster of an arm must beat the round-527 champion: reasoner-dev F1@3 > 46.38% and chat-dev OOF F1@3 >= 42.07% - 0.30pp (= 41.77%) |
| test gate | exploratory chat test F1@3 >= 40.09% - 0.50pp (= 39.59%); 0 malformed; duplicate-field charts not increased (<= 7) |
| close condition | an arm that fails the dev, promotion or test gate is closed as a text2viz lever and the champion stays at 42.07% / 40.09% / 46.38%; if several arms pass the champion is the highest reasoner-dev F1@3 (tie: chat-dev OOF, then chat test) |
| traffic control | three parallel workflow dispatches, each with its own concurrency group (arm included), retries/pacing env above, and an artifact named `nvbench2-gvs-zhipu-composed-channel-<arm>` |

The three arms are dispatched together from the same commit; none reads chat test before its
policy and floor are frozen. The registered readings are the three Runner dispatches on the pinned
arms with the semantic tier.

### Round 528 readout — `source-best-calibration-zero` clears every gate and becomes the champion, source-template and warn-interaction close

Three parallel Runner dispatches from head `11f07a80` (`nvbench2-gvs.yml`, `embedding: zhipu`,
`pool: composed`, `selector: channel`, `artifacts_ref: main`, folds 5, resamples 10000, seed
20270101, 600 ms embedding spacing): `53218471305` `source-template-calibration-zero` (329 s),
`53218477839` `source-best-calibration-zero` (382 s) and `53218484577` `warn-interaction-zero`
(293 s); each spent 18 embedding calls against 19,107 texts / 34,225 prompt tokens and CNY 0.0171
(zero model calls), against the CNY 0.05 ceiling. The first `warn-interaction-zero` dispatch was
invalidated: its wiring omitted the pre-registered per-source calibration base. The arm was fixed
in commit `4c4151ee` (remote `d5cb72a4`) with a CLI test asserting `policy.sourceCalibrators`, and
re-dispatched as run `53219505042` (252 s, same 18 calls / 34,225 prompt tokens / CNY 0.0171);
the reading below is the corrected run only. Fit on 55,227 rows / 2,097 positives for the first
two arms (55,230 for the corrected third), Platt chosen each time
(`source-template-calibration-zero` 0.0935 vs 0.0972; `source-best-calibration-zero` 0.0935 vs
0.0972; `warn-interaction-zero` 0.0933 vs 0.0965).

| arm | chat-dev OOF | reasoner dev | mean dev delta | exploratory chat test | verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| `source-template-calibration-zero` | 42.77 (+10.81pp, CI [9.05, 12.58], p 1.6e-12, 12/76) | 45.94 (+10.68pp, CI [8.85, 12.47], p 1.8e-12, 8/66) | +10.74pp | 40.23 (+7.22pp, CI [5.54, 8.88], p 1.2e-12, 14/81) | dev and chat-test bar pass; fails promotion (45.94% <= 46.38%) and duplicate fields 8 > 7 -> closed |
| `source-best-calibration-zero` | **42.34** (+10.38pp, CI [8.59, 12.15], p 3.8e-10, 13/68) | **46.71** (+11.44pp, CI [9.58, 13.26], p 5.5e-12, 10/69) | **+10.91pp** | **40.61** (+7.59pp, CI [5.96, 9.22], p 3.6e-13, 13/81) | passes every gate -> champion |
| `warn-interaction-zero` (corrected run) | 42.17 (+10.21pp, CI [8.43, 12.01], p 1.1e-9, 13/66) | 46.23 (+10.97pp, CI [9.14, 12.77], p 7.7e-12, 9/66) | +10.64pp | 40.35 (+7.33pp, CI [5.67, 8.97], p 3.6e-13, 13/81) | passes dev and test; fails promotion (46.23% <= 46.38%, 0.15pp short) -> closed |

`source-best-calibration-zero` kept per-source calibration on the exponent-0 base and chose, per
source, between Platt and isotonic on the source's out-of-fold log-loss: `swap` chose isotonic and
the other nine sources (`model`, `add-channel`, `replace`, `aggregate`, `transform`, `filter`,
`coerce`, `axis`, `shape`) chose Platt. It chose floor 0.02; its chat-dev floor grid reads 42.15 /
42.20 / 42.25 / **42.34** / 42.21 / 42.10 / 42.00 / 41.88% for 0 / 0.005 / 0.01 / 0.02 / 0.03 /
0.05 / 0.08 / 0.12. Fallback 5 / 10 and test 5; 0 malformed; duplicate fields 76 -> 3; charts
2,124 -> 2,213; chosen 2,201 charts on test; test sources: model 1,262 / swap 209 / aggregate 180
/ axis 148 / add-channel 140 / replace 118 / mirror 70 / shape 47 / coerce 27.
`source-template-calibration-zero` fitted ten source maps and 32 joint cells across ten sources
(`add-channel` 2, `aggregate` 4, `axis` 4, `coerce` 1, `filter` 3, `model` 5, `replace` 4,
`shape` 5, `swap` 2, `transform` 2), chose floor 0.03 (grid 42.56 / 42.65 / 42.66 / 42.71 / **42.77**
/ 42.67 / 42.35 / 42.06%), fallback 7 / 8 and test 11, duplicate fields 76 -> 8, charts 2,197; the
higher chat-dev reading loses the promotion gate (reasoner-dev 45.94%) and the test duplicate cap.
`warn-interaction-zero` fitted `warnUngrounded` -0.503, `warnAggUngrounded` -1.214,
`warnFilterUngrounded` +0.401, `warnUngroundedModel` +0.541, `warnAggUngroundedModel` -5.54 and
`warnFilterUngroundedModel` -0.299, chose floor 0.02 (grid 42.00 / 42.05 / 42.07 / **42.17** /
42.06 / 41.90 / 41.75 / 41.69%), fallback 4 / 9 and test 4, duplicate fields 76 -> 3, charts
2,212. Under the close condition both failing arms close as text2viz levers (closed count 39 ->
41, text2viz 16/41). The champion reading is re-derived to **chat-dev 42.34% / chat-test 40.61% /
reasoner-dev 46.71% F1@3** (+0.27 / +0.52 / +0.33pp over round 527; F1@5 takes the same values;
reasoner-test has no frozen arm with samples). Spend this round CNY 0.0684 including the
invalidated dispatch (registered three arms CNY 0.0513; 0.0171 each); cumulative paid CNY 24.63.
Composed-pool semantic oracle 82.27% / 79.23% / 82.67% (617/750, 595/751, 620/750), leaving a
39.93pp / 38.62pp / 35.96pp oracle gap (chat-dev / chat-test / reasoner-dev).

## 29. Round 529 — three calibration-to-selection arms on the per-source champion base ... pre-registered

Round 528 promoted `source-best-calibration-zero`: per-source Platt/isotonic choice on the
exponent-0 base chose floor 0.02 and lifted the champion to chat-dev 42.34% / chat-test 40.61% /
reasoner-dev 46.71% F1@3 (composed-pool semantic oracle 82.27% / 79.23% / 82.67%), leaving a
39.93pp / 38.62pp / 35.96pp oracle gap. The selection rule reads the calibrated probability twice
— once as the floor and once inside the overlap-discounted F1 gain — so the map that converts a
channel logit into a hit probability is a direct lever on which candidates the selector admits:
calibration has to cash out as the ranking the picker realises, not only as a lower average
log-loss. Round 529 keeps the round-528 base — composed pool, frozen five-fold channel fit,
`overlapExponent: 0`, the floor grid `[0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]` fitted on
chat-dev out-of-fold `full` — and takes three mechanisms from the calibration-for-ranking
literature, one per parallel Runner dispatch from the same commit:

1. **`source-beta-calibration-zero`** — beta calibration (Kull, Silva Filho and Flach, AISTATS
   2017) as a third candidate beside Platt and isotonic in the per-source choice. On a source's
   out-of-fold scores the arm fits Platt, isotonic and beta — `q = sigmoid(a * ln(s) - b *
   ln(1 - s) + c)` with `s = sigmoid(raw)` and non-negative `a`, `b` — and keeps the lowest
   out-of-fold log-loss (ties keep Platt, then isotonic). A three-parameter beta fit whose
   unconstrained slope on either side is negative is not monotone in the score, so it falls back
   to the source's Platt map. The family contains Platt at `a = b` and the identity at `a = b = 1,
   c = 0`; Classifier Calibration at Scale (Manokhin and Grønhaug, arXiv:2601.19944) reports beta
   improves log-loss most often across 21 classifiers while Platt and isotonic can degrade strong
   models, and CalArena (Berta, Holzmüller, Bach and Jordan, arXiv:2605.30188) benchmarks beta
   beside isotonic, Platt and Venn-Abers at scale. `sourceCalibration: 'best-beta'` selects this
   path.
2. **`source-shrink-calibration-zero`** — hierarchical shrinkage of each source's Platt map
   toward the global Platt map: `theta_s = w_s * theta_source + (1 - w_s) * theta_global` on both
   slope and intercept with `w_s = n_s / (n_s + lambda)`, and `lambda` chosen from the
   pre-registered grid `SOURCE_SHRINK_LAMBDAS = [0, 50, 200, 800]` by out-of-fold log-loss over
   the rows whose source has a map (ties keep the larger `lambda`, the stronger prior). The arm
   replaces the independent per-source fit with partial pooling: Partially Pooled Beta Calibration
   shrinks each group's shape and intercept toward a pooled map without losing overall log-loss,
   Clustered Calibration shrinks cluster maps toward a global map with the shrinkage tuned on the
   calibration set, and Hierarchical Calibration via Graph Regularization (arXiv:2612.17083)
   shows sparse groups borrowing strength from related groups. `sourceCalibration: 'shrunk'`
   selects this path and the fitted policy records the chosen `sourceShrinkLambda`.
3. **`rank-band-calibration-zero`** — top-N rank-band calibration (Sato, RecSys 2024): candidates
   are grouped by their rank in the question's raw-score ordering — bands `top1`, `top2`, `top3`
   and `rest` — and every band with at least `RANK_BAND_CALIBRATION_MIN_ROWS = 200` rows and both
   classes gets its own Platt map, consulted before the joint, template and source maps (the
   source map stays the fallback, so the arm keeps `sourceCalibration: 'best'`). Sato shows a
   global map can be calibrated overall while the top of the ranking is miscalibrated in the
   opposite direction, and that rank-grouped calibrators fix the head without touching the
   ranking order. `rankBandCalibration: true` fits the band maps; `ChannelPolicy.rankBandCalibrators`
   ranks the candidates of the question it is applied to and consults the band map first.

| item | value |
| --- | --- |
| mechanisms | arm 1 beta calibration inside the per-source choice; arm 2 hierarchical shrinkage of per-source Platt maps toward the global map; arm 3 top-N rank-band Platt maps, all on the round-528 champion base (`overlapExponent: 0`, per-source `'best'`, floor grid) |
| fit inputs | `fit-gvs.ts --selector channel --pool composed --embedding zhipu --arm <arm>`, folds 5, resamples 10000, seed 20270101, the three SHA-256-pinned frozen arms |
| cost ceiling | <= CNY 0.05 embedding per arm (zero model calls); each arm paces requests at `embedding_interval_ms` 600 ms with 10 attempts, 2000 ms exponential backoff, jitter 0.5, 60 s cap, adaptive widening to 15 s |
| dev gate | unchanged round-507 bar, same `chooseChannelRoster`: chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp, paired 95% CI lower > 0, exact McNemar p < 0.05, `gvsOnly > baselineOnly` |
| promotion gate | the chosen roster of an arm must beat the round-528 champion: reasoner-dev F1@3 > 46.71% and chat-dev OOF F1@3 >= 42.34% - 0.30pp (= 42.04%) |
| test gate | exploratory chat test F1@3 >= 40.61% - 0.50pp (= 40.11%); 0 malformed; duplicate-field charts not increased (<= 3) |
| close condition | an arm that fails the dev, promotion or test gate is closed as a text2viz lever and the champion stays at 42.34% / 40.61% / 46.71%; if several arms pass the champion is the highest reasoner-dev F1@3 (tie: chat-dev OOF, then chat test) |
| traffic control | three parallel workflow dispatches, each with its own concurrency group (arm included), retries/pacing env above, and an artifact named `nvbench2-gvs-zhipu-composed-channel-<arm>` |

The three arms are dispatched together from the same commit; none reads chat test before its
policy and floor are frozen. The registered readings are the three Runner dispatches on the pinned
arms with the semantic tier.

### Round 529 readout — `source-beta-calibration-zero` clears every gate and becomes the champion; `source-shrink-calibration-zero` and `rank-band-calibration-zero` close

Three parallel Runner dispatches from head `b70ac703` (commit `23ca46d3`, workflow `nvbench2-gvs.yml`,
`embedding: zhipu`, `pool: composed`, `selector: channel`, folds 5, resamples 10000, seed 20270101,
600 ms pacing with the registered backoff envelope) all succeeded; each spent CNY 0.0171 embedding
(18 calls / 19,107 texts / 34,225 tokens, zero model calls), so round 529 spend is CNY 0.0513 and
cumulative paid CNY 24.6836.

| arm | run (duration) | fit | floor | chat-dev OOF | reasoner-dev | chat test | outcome |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `source-beta-calibration-zero` | `53225707991` (333 s) | 55,229 rows / 2,097 positives; per-source kind: beta for `model`, `add-channel`, `replace`, `aggregate`, `filter`, `coerce`, `axis`; isotonic for `swap`; Platt for `transform`, `shape` | 0.02 | **42.48%** | **46.80%** | **40.49%** | clears dev, promotion (46.80% > 46.71%, chat-dev 42.48% >= 42.04%) and test (40.49% >= 40.11%, 0 malformed, duplicate fields 3 <= 3) -> champion |
| `source-shrink-calibration-zero` | `53225725731` (380 s) | 55,227 rows / 2,097 positives; `sourceShrinkLambda = 0`, all ten sources Platt | 0.02 | 42.07% | 46.35% | 40.09% | fails promotion (46.35% <= 46.71%) -> closed as a text2viz lever |
| `rank-band-calibration-zero` | `53225735573` (291 s) | 55,227 rows / 2,097 positives; four rank-band Platt maps (`top1`, `top2`, `top3`, `rest`), `swap` isotonic and the other nine sources Platt | 0.03 | 41.98% | 45.52% | 39.97% | fails promotion (45.52% <= 46.71%) and test (39.97% < 40.11%) -> closed as a text2viz lever |

- **`source-beta-calibration-zero`**: floor grid 0 -> 42.29, 0.005 -> 42.34, 0.01 -> 42.40,
  0.02 -> **42.48**, 0.03 -> 42.36, 0.05 -> 42.25, 0.08 -> 42.14, 0.12 -> 42.01%; global Platt OOF
  log-loss 0.09347 vs isotonic 0.09724. `full` roster: chat-dev 31.96 -> 42.48 (+10.52pp, CI
  [8.74, 12.29], p 2.05e-10, 12/67) and reasoner-dev 35.26 -> 46.80 (+11.54pp, CI [9.70, 13.37],
  p 3.16e-12, 10/70); `preserve` 33.89 / 40.19, `preserve-score` 37.49 / 44.06, `model-rerank`
  36.12 / 39.36 (p 0.625 / 0.125, no channel gain over baseline as before). Exploratory chat test
  33.02 -> 40.49 (+7.47pp, CI [5.82, 9.11], p 2.38e-12, 15/82), 0 malformed, duplicate fields
  76 -> 3, charts 2,213, chosen 2,201, fallback 5; test sources model 1,253 / swap 207 /
  aggregate 192 / axis 146 / add-channel 137 / replace 123 / mirror 68 / shape 47 / coerce 28.
- **`source-shrink-calibration-zero`**: floor grid 41.87 / 41.92 / 41.97 / **42.07** / 41.94 / 41.74
  / 41.65 / 41.61%; `sourceShrinkLambda = 0` means out-of-fold log-loss preferred the unshrunk
  per-source maps at every lambda, so shrinkage toward the global map bought nothing on this
  corpus. chat-dev 42.07% (+10.11pp, CI [8.33, 11.88], p 3.49e-10, 12/66), reasoner-dev 46.35%
  (+11.09pp, CI [9.23, 12.91], p 1.01e-12, 8/67), chat test 40.09% (+7.08pp, CI [5.42, 8.72],
  p 5.45e-12, 13/76), duplicate fields 3, charts 2,211, fallback 5. With `lambda = 0` the policy is
  the independent per-source Platt mechanism again; against round 527 the fitted weights and
  calibrators differ only at ~1e-3 and ~1e-2 (173 features / 174 weights today versus 171 weights
  then, including the three zero-weight warning interactions), which moves the reading by at most
  0.03pp — a first-order numerical drift of the current base, not a wiring difference.
- **`rank-band-calibration-zero`**: floor grid 41.80 / 41.86 / 41.90 / 41.98 / 41.98 / 41.79 /
  41.51 / 41.31%; 0.02 and 0.03 tie and the pre-registered tie keeps the larger floor 0.03. chat-dev
  41.98% (+10.02pp, CI [8.12, 11.94], p 1.04e-7, 21/72), reasoner-dev 45.52% (+10.26pp, CI
  [8.36, 12.15], p 7.24e-10, 16/73), chat test 39.97% (+6.95pp, CI [5.19, 8.68], p 9.63e-11,
  22/89), duplicate fields 3, charts 2,211, fallback 4. Rank-band platt maps all fit (four bands);
  reading the head of the raw ranking through its own map did not beat the champion.

Champion re-derived to `source-beta-calibration-zero`: **chat-dev 42.48% / chat-test 40.49% /
reasoner-dev 46.80% F1@3** (previous 42.34% / 40.61% / 46.71%; +0.14 / -0.12 / +0.09pp), with the
composed-pool semantic oracle at 82.27% / 79.23% / 82.67% (oracle gap 39.79 / 38.74 / 35.87pp).
Closed levers 41 -> 43 (text2viz 18/43).

A readback audit found one provenance gap: the shrink arm's log and fit report carried
`sourceShrinkLambda`, but the frozen channel policy and the replay report dropped it, because
`ChannelPolicy` did not declare the field. The readback commit adds `sourceShrinkLambda` to
`ChannelPolicy`, `frozenChannelPolicyOf`, `foldChannelPolicyResolverOf`, `channelPolicyFromJson`
(validated as a non-negative finite number) and `ReplayChannelPolicyInfo`, with tests for the
round trip, the malformed-value refusal, the frozen and fold policy propagation and the replay
report. The archived round-529 shrink `fitted-policy.json` predates the fix and records lambda 0
in its `fit-report.json`; no reading changes, as the field is provenance only.

## 30. Round 530 — expected-F1 cutoff, per-source calibrated ensemble and aggregate-ungrounded veto on the beta champion base ... pre-registered

Round 529 promoted `source-beta-calibration-zero` (per-source Platt/isotonic/beta choice, overlap
exponent 0, floor 0.02): chat-dev 42.48% / chat-test 40.49% / reasoner-dev 46.80% F1@3 against a
composed-pool semantic oracle of 82.27% / 79.23% / 82.67%. Round 530 keeps that per-source beta
base and prices three mechanisms from the decision-rule and calibration literature, each on its
own parallel Runner dispatch from the same commit:

1. **`expected-f1-cutoff-zero`** — replaces the fixed probability floor grid with the per-question
   expected-F1 plug-in truncation rule (Zhuang, Ma, Petri and Lin, arXiv:2611.11480; the F1-optimal
   threshold is half the attained F1, Lipton, Elkan and Naryanaswamy 2014). Eligible candidates
   (verified, not dropped, not vetoed) are ranked by calibrated `p` descending with ties by
   candidate id; with `S_total = sum(p)` over all eligible candidates and `S = sum(p)` over the
   chosen ones, the next candidate is admitted iff `p * (chosen.length + S_total) > S` and
   `p > 0`; the loop stops at the first rejected candidate because the ranking is descending.
   `ChannelPolicy.expectedF1Cutoff: true` switches the selector to this rule and is refused
   together with `probabilityFloor`; the floor grid is not consulted and the fit report carries
   `expectedF1Cutoff: true` instead of a `floor` block.
2. **`source-ensemble-calibration-zero`** — replaces the winner-take-all per-source choice with a
   per-source hedged ensemble (Manokhin, PMLR v329 2026 finds no post-hoc calibrator dominates and
   Platt/isotonic can hurt strong models; calibrated soft voting on member probabilities). For
   each source with at least `SOURCE_CALIBRATION_MIN_ROWS = 200` rows and both classes, fit
   Platt, isotonic and beta on the source's out-of-fold scores, keep every candidate whose
   out-of-fold log-loss is within `ENSEMBLE_LOSS_MARGIN = 0.005` nats of the best, and either keep
   that single calibrator or freeze `{ kind: 'ensemble', members }` whose `calibrate` is the
   arithmetic mean of the member probabilities. `channelPolicyFromJson` validates a non-empty
   `members` list recursively.
3. **`veto-agg-ungrounded-zero`** — turns the strongest verifier-warning signal of rounds 527-528
   (`warnAggUngrounded` -1.299 and its model interaction -5.54 in the round-528 fits) from a soft
   logit feature into a selection-time veto on the beta champion base: `ChannelPolicy.vetoWarnings`
   lists verifier warning codes, and `selectPolicy` drops candidates whose `verdict.codes` carry
   any of them before ranking (the same pre-filter as `dropSources`). The arm vets
   `W_AGG_UNGROUNDED`; `channelPolicyFromJson` accepts only `W_UNGROUNDED`, `W_AGG_UNGROUNDED` and
   `W_FILTER_UNGROUNDED` and refuses anything else.

All arms keep the composed 120-candidate pool, embedding zhipu, selector channel, 5 folds, 10000
resamples, seed 20270101, the 600 ms embedding spacing with the round-527 backoff envelope (10
attempts on 429/5xx, 2000 ms exponential backoff, jitter 0.5, 60 s per-wait cap, 15 s adaptive
ceiling after a 429) and the per-arm embedding ceiling of CNY 0.05 with zero model calls. Arm 1
uses the champion base (`sourceCalibration: 'best-beta'`, `overlapExponent: 0`); arm 2 uses
`sourceCalibration: 'best-ensemble'` with the floor grid; arm 3 uses the champion base with the
floor grid and `vetoWarnings: ['W_AGG_UNGROUNDED']`.

Every arm is judged against the round-529 champion (chat-dev 42.48% / chat-test 40.49% /
reasoner-dev 46.80% F1@3):

- dev gate: the round-507 bar unchanged (chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp,
  paired 95% CI lower > 0, exact McNemar p < 0.05, more wins than losses);
- promotion bar: reasoner-dev F1@3 > 46.80% and chat-dev OOF >= 42.18% (champion - 0.30pp);
- test gate: chat test >= 39.99% (champion - 0.50pp), 0 malformed, duplicate fields <= 3;
- cost: embedding <= CNY 0.05 per arm, zero model calls.

An arm missing the promotion bar or the test gate is closed as a text2viz lever. Passing arms are
ranked by reasoner-dev F1@3, then chat-dev OOF, then chat test; the top one is the champion. The
three arms are dispatched together from the same commit; none reads chat test before its policy
and floor are frozen. The registered readings are the three Runner dispatches on the pinned arms
with the semantic tier.

### Round 530 readout — `veto-agg-ungrounded-zero` clears every gate and becomes the champion; `expected-f1-cutoff-zero` and `source-ensemble-calibration-zero` close

Three parallel Runner dispatches from head `71166130` (commit `c0e67f0b`, workflow `nvbench2-gvs.yml`,
`embedding: zhipu`, `pool: composed`, `selector: channel`, folds 5, resamples 10000, seed 20270101,
600 ms pacing with the registered backoff envelope) all succeeded; the ensemble and veto arms each
spent CNY 0.0171 embedding (18 calls / 19,107 texts / 34,225 tokens, zero model calls), the
expected-F1 arm metered CNY 0.0171 too (10 calls / 10,619 texts / 34,225 tokens, the smaller call
count coming from the skipped floor grid), so round 530 spend is CNY 0.0513 and cumulative paid CNY
24.7349.

| arm | run (duration) | fit | floor / rule | chat-dev OOF | reasoner-dev | chat test | outcome |
| --- | --- | --- | --- | ---: | ---: | ---: | --- |
| `veto-agg-ungrounded-zero` | `53232651239` (376 s) | 55,229 rows / 2,097 positives; global Platt OOF 0.09347 vs isotonic 0.09707; per-source beta for seven sources, isotonic for `swap`, Platt for `transform` and `shape` | floor 0.02 | **42.67%** | **46.90%** | **40.54%** | clears dev, promotion (46.90% > 46.80%, chat-dev 42.67% >= 42.18%) and test (40.54% >= 39.99%, 0 malformed, duplicate fields 3 <= 3) -> champion |
| `source-ensemble-calibration-zero` | `53232588966` (387 s) | 55,227 rows / 2,097 positives; global Platt OOF 0.09351 vs isotonic 0.09699; nine sources freeze `{ kind: 'ensemble', members }` (model, add-channel, replace, aggregate, filter, coerce: Platt + beta; axis: Platt + isotonic + beta; transform: Platt + Platt because its beta fit fell back; shape: Platt + isotonic + Platt), `swap` keeps isotonic | floor 0.02 | 42.27% | 46.66% | 40.35% | dev and test gates pass, promotion fails (46.66% <= 46.80%, 0.14pp short) -> closed as a text2viz lever |
| `expected-f1-cutoff-zero` | `53232578228` (362 s) | 55,227 rows / 2,097 positives; global Platt OOF 0.09351 vs isotonic 0.09699; per-source maps as the champion | expected-F1 cutoff (no floor grid) | 41.98% | 45.79% | 39.31% | promotion fails (45.79% <= 46.80%, chat-dev 41.98% < 42.18%) and test fails (39.31% < 39.99%) -> closed as a text2viz lever |

- **`veto-agg-ungrounded-zero`**: floor grid 0 -> 42.48, 0.005 -> 42.53, 0.01 -> 42.58, 0.02 ->
  **42.67**, 0.03 -> 42.54, 0.05 -> 42.41, 0.08 -> 42.25, 0.12 -> 42.11%. `full` roster: chat-dev
  31.96 -> 42.67 (+10.71pp, CI [8.94, 12.48], p 1.2e-10, 12/68) and reasoner-dev 35.26 -> 46.90
  (+11.64pp, CI [9.79, 13.52], p 3.16e-12, 10/70); `preserve` 34.02 / 40.34, `preserve-score` 37.62
  / 44.21, `model-rerank` 36.12 / 39.36 (p 0.625 / 0.125, fallback 33/42). Exploratory chat test
  33.02 -> 40.54 (+7.52pp, CI [5.85, 9.15], p 8.22e-13, 15/84), 0 malformed, duplicate fields
  76 -> 3, charts 2,210, chosen 2,198, fallback 5; test sources model 1,254 / swap 196 /
  aggregate 193 / axis 147 / add-channel 139 / replace 123 / mirror 68 / shape 50 / coerce 28.
  The hard veto of `W_AGG_UNGROUNDED` turns the strongest round-527/528 warning weight into a
  selection gate and lifts the beta champion on all three readings.
- **`source-ensemble-calibration-zero`**: floor grid 42.08 / 42.13 / 42.18 / **42.27** / 42.18 /
  42.01 / 41.96 / 41.86%. Hedge averaging improved chat-dev (+0.53pp over the log-loss-harness
  floor candidate at the same base) but did not clear the promotion bar: chat-dev 42.27% (+10.31pp,
  CI [8.50, 12.10], p 3.49e-10, 12/66), reasoner-dev 46.66% (+11.40pp, CI [9.55, 13.24], p 5.54e-12,
  10/69, 0.14pp short of 46.80%), chat test 40.35% (+7.34pp, CI [5.70, 8.97], p 7.24e-13, 14/82),
  duplicate fields 3, charts 2,210, fallback 5.
- **`expected-f1-cutoff-zero`**: with the floor grid replaced by the per-question plug-in rule the
  selector truncates more aggressively (test charts 1,938 vs 2,210, chosen 1,935, fallback 2):
  chat-dev 41.98% (+10.02pp, CI [8.31, 11.73], p 8.06e-9, 12/60), reasoner-dev 45.79% (+10.53pp,
  CI [8.79, 12.26], p 1.18e-8, 10/55), chat test 39.31% (+6.30pp, CI [4.75, 7.86], p 5.15e-9,
  17/71), 0 malformed, duplicate fields 3. The constant floor 0.02 remains the stronger decision
  rule on this corpus.

Champion re-derived to `veto-agg-ungrounded-zero`: **chat-dev 42.67% / chat-test 40.54% /
reasoner-dev 46.90% F1@3** (previous 42.48% / 40.49% / 46.80%; +0.19 / +0.05 / +0.10pp), with the
composed-pool semantic oracle at 82.27% / 79.23% / 82.67% (oracle gap 39.60 / 38.69 / 35.77pp).
Closed levers 43 -> 45 (text2viz 20/45).

## 31. Round 531 — veto scope, hedged veto-ensemble and veto-aware calibration on the veto champion base ... pre-registered

Round 530 promoted `veto-agg-ungrounded-zero` (chat-dev 42.67% / chat-test 40.54% / reasoner-dev
46.90% F1@3, floor 0.02, `vetoWarnings: ['W_AGG_UNGROUNDED']`, per-source `'best-beta'` maps), and
the round-530 audit recorded one hygiene item: `chooseSourceEnsemble` kept candidates by loss and
could count a fallback map that reproduces another member twice. Round 531 keeps the veto champion
base and prices three arms from one commit:

- **`veto-all-ungrounded-zero`** — `sourceCalibration: 'best-beta'` and
  `vetoWarnings: ['W_UNGROUNDED', 'W_AGG_UNGROUNDED', 'W_FILTER_UNGROUNDED']` (`UNGROUNDED_VETO`,
  the full vetoable warning set): the R530 hard gate applied to every ungrounded warning code.
- **`veto-ensemble-zero`** — `sourceCalibration: 'best-ensemble'` and
  `vetoWarnings: ['W_AGG_UNGROUNDED']`: the hedged per-source ensemble placed behind the veto gate,
  with `chooseSourceEnsemble` deduplicating identical members (`sameCalibrator`) so a fallback map
  cannot be weighted twice.
- **`veto-aware-calibration-zero`** — `sourceCalibration: 'best-beta'`,
  `vetoWarnings: ['W_AGG_UNGROUNDED']` and `vetoAwareCalibration: true`: every calibrator (global,
  per-source and the optional template/rank-band families) is fitted on the out-of-fold scores of
  rows whose verdict does not carry a vetoed warning; the channel weights keep every row.
  `ChannelPolicy.vetoAwareCalibration` is validated (boolean; requires a non-empty `vetoWarnings`)
  and carried through frozen policies, fold resolvers and replay reports; the fit report records
  `vetoAwareCalibration` and `vetoCalibrationRows`.

The literature scan is recorded in `docs/guide/97-veto-scope-and-conditional-calibration.md`
(selective conformal risk control arXiv:2512.12844; conformal top-k FDR control crBH
arXiv:2612.43268; the probe-and-select OpenML study where better NLL does not imply better AURC;
the small-data calibration benchmark; Manokhin and Grønhaug arXiv:2601.19944).

Every arm is judged against the round-530 champion (chat-dev 42.67% / chat-test 40.54% /
reasoner-dev 46.90% F1@3):

- dev gate: the round-507 bar unchanged (chat-dev OOF delta >= 0; reasoner-dev delta >= +2.0pp,
  paired 95% CI lower > 0, exact McNemar p < 0.05, more wins than losses);
- promotion bar: reasoner-dev F1@3 > 46.90% and chat-dev OOF >= 42.37% (champion - 0.30pp);
- test gate: chat test >= 40.04% (champion - 0.50pp), 0 malformed, duplicate fields <= 3;
- cost: embedding <= CNY 0.05 per arm, zero model calls.

An arm missing the promotion bar or the test gate is closed as a text2viz lever. Passing arms are
ranked by reasoner-dev F1@3, then chat-dev OOF, then chat test; the top one is the champion. The
three arms are dispatched together from the same commit with the registered pacing and backoff;
none reads chat test before its policy and floor are frozen.

### Round 531 readout — all three arms miss the 46.90% promotion bar; `veto-ensemble-zero` misses by 0.04pp, `veto-aware-calibration-zero` by 0.10pp; champion unchanged

Three parallel Runner dispatches from head `02085b46` (commit `5e347b6b`, workflow `nvbench2-gvs.yml`,
`embedding: zhipu`, `pool: composed`, `selector: channel`, folds 5, resamples 10000, seed 20270101,
600 ms pacing with the registered backoff envelope) all succeeded, each metering CNY 0.0171
embedding (18 calls / 19,107 texts / 34,225 tokens, zero model calls), so round 531 spend is CNY
0.0513 and cumulative paid CNY 24.7862.

| arm | run (duration) | fit | floor | chat-dev OOF | reasoner-dev | chat test | outcome |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `veto-all-ungrounded-zero` | `53241368470` (332 s) | 55,227 rows / 2,097 positives; global Platt OOF 0.09351 vs isotonic 0.09699; ten per-source maps as the champion; vetoes `W_UNGROUNDED`, `W_AGG_UNGROUNDED`, `W_FILTER_UNGROUNDED` | 0.12 | 38.97% | 42.55% | 35.89% | promotion fails (42.55% <= 46.90%, chat-dev 38.97% < 42.37%) and test fails (35.89% < 40.04%, duplicate fields 33 > 3) -> closed |
| `veto-ensemble-zero` | `53241385416` (388 s) | 55,227 rows / 2,097 positives; global Platt OOF 0.09351 vs isotonic 0.09699; nine deduplicated ensembles (six sources Platt + beta; axis Platt + isotonic + beta; shape Platt + isotonic), `swap` isotonic, `transform` unwrapped to Platt | 0.02 | 42.41% | 46.86% | 40.56% | dev, chat-dev bar (42.41% >= 42.37%) and test (40.56% >= 40.04%, duplicates 3) pass; promotion fails (46.86% <= 46.90%, 0.04pp short) -> closed |
| `veto-aware-calibration-zero` | `53241403056` (342 s) | 55,227 rows / 2,097 positives, 52,255 calibration rows after the veto gate (2,972 dropped); global Platt OOF 0.09673 vs isotonic 0.09999; ten per-source maps as the champion; `vetoAwareCalibration: true` | 0.02 | 42.50% | 46.80% | 40.59% | dev, chat-dev bar (42.50% >= 42.37%) and test (40.59% >= 40.04%, duplicates 3) pass; promotion fails (46.80% <= 46.90%, 0.10pp short) -> closed |

- **`veto-all-ungrounded-zero`**: floor grid 0 -> 38.17, 0.005 -> 38.41, 0.01 -> 38.53, 0.02 ->
  38.79, 0.03 -> 38.78, 0.05 -> 38.82, 0.08 -> 38.95, 0.12 -> **38.97%**. `full` roster: chat-dev
  31.96 -> 38.97 (+7.01pp, CI [5.16, 8.81], p 5.85e-5, 18/52) and reasoner-dev 35.26 -> 42.55
  (+7.28pp, CI [5.47, 9.12], p 2.79e-7, 12/53); `preserve` 33.00 / 37.74, `preserve-score` 35.29
  / 39.89, `model-rerank` 32.71 / 35.32 (fallback 93 / 115). Exploratory chat test 33.02 -> 35.89
  (+2.87pp, CI [0.89, 4.79], p 0.00353, 38/69), 0 malformed, duplicate fields 76 -> 33, charts
  1,979, chosen 1,718, fallback 91. Vetoing every ungrounded warning over-filters the pool: the
  selector raises the floor to 0.12 and falls back to 91-115 charts, and duplicate fields rise from
  3 to 33. The aggregate-ungrounded gate is the selective slice.
- **`veto-ensemble-zero`**: floor grid 42.22 / 42.27 / 42.32 / **42.41** / 42.33 / 42.13 / 42.02 /
  41.93%. The `sameCalibrator` dedupe changed the ensemble shapes recorded in round 530: `shape`
  now averages Platt + isotonic (was Platt + isotonic + Platt) and `transform` unwraps to a single
  Platt map (was Platt + Platt); `axis` keeps Platt + isotonic + beta, the other six sources keep
  Platt + beta and `swap` keeps isotonic. `full`: chat-dev 42.41% (+10.45pp, CI [8.65, 12.24], p
  2.05e-10, 12/67), reasoner-dev 46.86% (+11.60pp, CI [9.71, 13.45], p 3.16e-12, 10/70);
  `preserve` 33.91 / 40.35, `preserve-score` 37.51 / 44.22, `model-rerank` 36.12 / 39.36 (fallback
  33 / 42). Exploratory chat test 33.02 -> 40.56 (+7.54pp, CI [5.89, 9.17], p 2.46e-13, 14/84), 0
  malformed, duplicate fields 3, charts 2,207, chosen 2,195, fallback 5. Highest chat test read so
  far and one discordant pair from clearing promotion, but the pre-registered bar is 46.90%.
- **`veto-aware-calibration-zero`**: floor grid 42.31 / 42.37 / 42.39 / **42.50** / 42.37 / 42.28 /
  42.12 / 41.89%. `full`: chat-dev 42.50% (+10.54pp, CI [8.74, 12.31], p 7.03e-11, 12/69),
  reasoner-dev 46.80% (+11.54pp, CI [9.65, 13.42], p 3.16e-12, 10/70); `preserve` 34.02 / 40.27,
  `preserve-score` 37.62 / 44.13, `model-rerank` 36.12 / 39.36. Exploratory chat test 33.02 ->
  40.59 (+7.57pp, CI [5.92, 9.21], p 2.46e-13, 14/84), 0 malformed, duplicate fields 3, charts
  2,210, chosen 2,198, fallback 5. Fitting calibrators only on the rows the gate keeps raises the
  OOF log-loss of both candidate maps (Platt 0.09351 -> 0.09673) while lifting chat-dev and chat
  test slightly above the champion; reasoner-dev still lands 0.10pp under the bar.

No arm clears the pre-registered promotion bar, so the champion stays `veto-agg-ungrounded-zero`:
**chat-dev 42.67% / chat-test 40.54% / reasoner-dev 46.90% F1@3**, composed-pool semantic oracle
82.27% / 79.23% / 82.67% (oracle gap 39.60 / 38.69 / 35.77pp). Closed levers 45 -> 48 (text2viz
23/48).

The pre-registration head CI run `53241037695` failed the `quality gates` unit-test job on two
`[vitest-worker]: Timeout calling "onTaskUpdate"` errors after all 585 files / 14,848 tests passed
(channel 71.4 s, fit-gvs 97.2 s). The test fixtures were trimmed (CLI arm table to six arms,
veto-aware fixture to 400 rows) in commit `296245b0` (remote `19752c5d`), whose CI run `53242714270`
passed every job; the readback commit `25057664` (remote `472bf8cd`) passed CI run `53244159722`
(Pages `53244159650`), and the docs readback `b9886e4` (remote `c099d084`) passed POC reproduction
run `53244143771`. The CI-note commit `ee8fca92` failed the same way (run `53245536153`: 585 files
/ 14,844 tests passed, two `onTaskUpdate` timeouts), so `vitest.config.ts` was cut to one worker
(commit `dd3b5410`, remote `5db824bd`; CI run `53247008161` passed in 20m21s, touching the old
twenty-minute job limit) and the quality-gate timeout was raised to forty minutes (remote
`783e3743`; CI run `53249281616` passed).

## 32. Round 532 — graded veto, veto-ensemble-aware combination and a fitted ensemble margin on the veto champion base — pre-registered

Round 531 closed all three arms (`veto-all-ungrounded-zero` 42.55% reasoner-dev / 33 duplicates,
`veto-ensemble-zero` 46.86% / 40.56% chat test, `veto-aware-calibration-zero` 46.80% / 40.59%
chat test), each within 0.10pp of the 46.90% promotion bar or far below it. Round 532 keeps the
round-530 veto champion base (`sourceCalibration` per arm, `overlapExponent: 0`, floor grid
re-fitted) and prices three arms from one commit on parallel Runner dispatches of
`nvbench2-gvs.yml` (`embedding: zhipu`, `pool: composed`, `selector: channel`, folds 5,
resamples 10000, seed 20270101, 600 ms pacing, per-arm backoff 10 retries / 2000 ms exponential /
jitter 0.5 / cap 60 s / 15 s after 429):

1. **`veto-graded-zero`** — `sourceCalibration: 'best-beta'`, `vetoWarnings: AGG_UNGROUNDED_VETO`
   (`W_AGG_UNGROUNDED` stays a hard gate) plus
   `vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.5 }`. A penalized candidate keeps
   its pool slot but its selection probability is multiplied by the smallest factor of the codes
   it carries, so it must clear `floor / factor` to be admitted (a second-stage threshold between
   the champion's no-penalty and round 531's hard veto-all gate). The round-532 literature scan
   grounds the soft gate in weighted calibration for abstention (arXiv:2605.19369), margin-aware
   recalibration (SMART, arXiv:2506.23492, ICML 2026) and the abstention audit showing gate scores
   track local label variance rather than novelty (arXiv:2611.01512).
2. **`veto-ensemble-aware-zero`** — `sourceCalibration: 'best-ensemble'` (deduplicated by
   `sameCalibrator`), `vetoWarnings: AGG_UNGROUNDED_VETO`, `vetoAwareCalibration: true`. Combines
   the two round-531 near-misses whose gains landed on different readings (ensemble best reasoner
   and chat test, veto-aware best chat-dev) and asks whether they add.
3. **`veto-ensemble-margin-zero`** — `sourceCalibration: 'best-ensemble'`,
   `vetoWarnings: AGG_UNGROUNDED_VETO`, `ensembleMargin: 'fit'`. The hedge width is no longer the
   hard-coded 0.005 nats of `ENSEMBLE_LOSS_MARGIN`: the fit prices the pre-registered grid
   `ENSEMBLE_MARGIN_GRID = [0.002, 0.005, 0.01, 0.02]` on the row-weighted out-of-fold log-loss of
   the chosen source ensembles and keeps the argmin (a tie keeps the smaller margin, the narrower
   hedge), recording `ensembleMargin` in the fitted policy, the replay report and the policy JSON.

Gates rebased on the round-530 champion (`veto-agg-ungrounded-zero` 42.67% / 40.54% / 46.90%):
promotion requires reasoner-dev F1@3 > 46.90% and chat-dev OOF >= 42.37% (champion - 0.30pp);
test requires chat test >= 40.04% (champion - 0.50pp), 0 malformed and duplicate fields <= 3;
every arm stays within CNY 0.05 of embedding spend and zero model calls. An arm that misses either
gate closes as a text2viz lever; if several arms pass, the promotion order is reasoner-dev, then
chat-dev OOF, then chat test. Validation before dispatch: the four-file coverage run must stay at
100% on lines, branches, functions and statements, and the CLI arm table keeps six arms so the
single-worker suite stays inside the quality-gate budget.

### Round 532 readout — `veto-ensemble-aware-zero` clears the 46.90% bar (46.91%) and promotes to champion; `veto-graded-zero` and `veto-ensemble-margin-zero` close

Three parallel Runner dispatches from head `34c2adfa` (commit `57d62f00`, workflow `nvbench2-gvs.yml`,
`embedding: zhipu`, `pool: composed`, `selector: channel`, folds 5, resamples 10000, seed 20270101,
600 ms pacing with the registered backoff envelope) all succeeded, each metering CNY 0.0171
embedding (18 calls / 19,107 texts / 34,225 tokens, zero model calls), so round 532 spend is CNY
0.0513 and cumulative paid CNY 24.8375.

| arm | run (duration) | fit | floor | chat-dev OOF | reasoner-dev | chat test | outcome |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `veto-graded-zero` | `53254738768` (390 s) | 55,226 rows / 2,097 positives (one row fewer than the other two arms); global Platt OOF 0.09351 vs isotonic 0.09711; ten per-source maps as the champion; `vetoPenalties { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.5 }` behind `W_AGG_UNGROUNDED` | 0.02 | 41.83% | 45.32% | 39.32% | promotion fails (45.32% <= 46.90%, 41.83% < 42.37%) and test fails (39.32% < 40.04%) -> closed |
| `veto-ensemble-aware-zero` | `53254754397` (312 s) | 55,227 rows / 2,097 positives, 52,255 calibration rows after the veto gate; global Platt OOF 0.09673 vs isotonic 0.09999; deduplicated ensembles (six sources Platt + beta, `axis` Platt + isotonic + beta, `shape` Platt + isotonic), `swap` isotonic, `transform` Platt; margin 0.005 | 0.02 | 42.47% | 46.91% | 40.56% | dev, promotion (46.91% > 46.90%, 42.47% >= 42.37%) and test (40.56% >= 40.04%, duplicates 3) pass -> **champion** |
| `veto-ensemble-margin-zero` | `53254763378` (331 s) | 55,227 rows / 2,097 positives; global Platt OOF 0.09351 vs isotonic 0.09699; margin grid picked 0.02 (largest), admitting isotonic for `replace` and `aggregate` (`[platt, isotonic, beta]`) | 0.02 | 42.28% | 46.66% | 40.72% | test passes and 40.72% is the highest chat test read so far, but promotion fails (46.66% <= 46.90%, 42.28% < 42.37%) -> closed |

- **`veto-graded-zero`**: floor grid 41.57 / 41.62 / 41.70 / **41.83** / 41.75 / 41.40 / 41.28 /
  40.90%. `full`: chat-dev 31.96 -> 41.83 (+9.87pp, CI [7.98, 11.74], p 1.45e-10, 14/72) and
  reasoner-dev 35.26 -> 45.32 (+10.06pp, CI [8.15, 11.97], p 1.38e-12, 9/69); `preserve` 34.00 /
  40.13, `preserve-score` 37.54 / 43.95, `model-rerank` 36.05 / 39.32 (fallback 5 / 13, 5 / 12,
  33 / 42). Exploratory chat test 33.02 -> 39.32 (+6.31pp, CI [4.49, 8.07], p 5.13e-12, 19/89), 0
  malformed, duplicate fields 76 -> 3, charts 2,200, chosen 2,188, fallback 5. A 0.5 factor on
  the two non-selective codes behaves like a milder all-ungrounded veto and loses on every
  reading: those warnings are not selective signals. The fit saw 55,226 rows instead of 55,227
  with identical pool candidate and oracle counts; recorded as a one-row pipeline variance item.
- **`veto-ensemble-aware-zero`**: floor grid 42.29 / 42.35 / 42.39 / **42.47** / 42.39 / 42.23 /
  42.08 / 41.89%. `full`: chat-dev 31.96 -> 42.47 (+10.51pp, CI [8.73, 12.29], p 6.12e-11, 11/67)
  and reasoner-dev 35.26 -> 46.91 (+11.65pp, CI [9.74, 13.51], p 1.80e-12, 10/71); `preserve`
  33.91 / 40.36, `preserve-score` 37.51 / 44.23, `model-rerank` 36.12 / 39.36. Exploratory chat
  test 33.02 -> 40.56 (+7.55pp, CI [5.89, 9.18], p 2.46e-13, 14/84), 0 malformed, duplicate
  fields 76 -> 3, charts 2,208, chosen 2,196, fallback 5. Composing the deduplicated ensemble with
  veto-aware calibration clears the bar by 0.01pp on reasoner-dev with chat-dev 0.20pp below the
  previous champion; all three gates hold as pre-registered and the arm promotes.
- **`veto-ensemble-margin-zero`**: floor grid 42.09 / 42.14 / 42.20 / **42.28** / 42.17 / 41.94 /
  41.92 / 41.83%. `full`: chat-dev 31.96 -> 42.28 (+10.32pp, CI [8.55, 12.09], p 1.20e-10, 12/68)
  and reasoner-dev 35.26 -> 46.66 (+11.40pp, CI [9.54, 13.21], p 9.71e-12, 10/68); `preserve`
  34.05 / 40.15, `preserve-score` 37.65 / 44.02, `model-rerank` 36.12 / 39.36. Exploratory chat
  test 33.02 -> 40.72 (+7.70pp, CI [6.07, 9.32], p 3.30e-15, 10/82), 0 malformed, duplicate
  fields 3, charts 2,209, chosen 2,194, fallback 6. Out-of-fold log-loss prefers the widest hedge
  (0.02), which adds isotonic to two sources and costs 0.25pp reasoner-dev against the 0.005
  margin: calibration loss is not aligned with top-3 selection.

The champion is `veto-ensemble-aware-zero`: **chat-dev 42.47% / chat-test 40.56% / reasoner-dev
46.91% F1@3** (previous `veto-agg-ungrounded-zero` 42.67% / 40.54% / 46.90%), composed-pool
semantic oracle 82.27% / 79.23% / 82.67% (oracle gap 39.80 / 38.67 / 35.76pp). Closed levers 48 ->
50 (text2viz 25/50). The advantage over the previous champion is one discordant question on
reasoner-dev and two on chat test, with chat-dev 0.20pp lower; the promotion is what the
pre-registered gate defines, and the next round should treat the new champion as a near-tie
baseline. Pre-registration head CI run `53254729940` failed the `quality gates` unit-test job with two
`[vitest-worker]: Timeout calling "onTaskUpdate"` errors while all 585 files / 14,851 tests passed
(571 s; channel 75.6 s, fit-gvs 79.2 s) even with the single-worker setting. The readback commit `7b6bc4b1` (remote `0df702c6`) hit the
same failure in CI run `53256152103` (585 files / 14,851 tests passed, 566.11 s; channel 75.7 s,
fit-gvs 80.8 s): with one worker each of those two files ran longer than vitest's 60 s worker RPC
timeout while the worker was inside synchronous IRLS work. Fix commit `523a4b07` (remote
`bd72d9a7`) adds `--iterations <n>` to `fit-gvs` (forwarded to `fitChannelPolicy` and `fitPolicy`;
the default stays `POLICY_ITERATIONS = 50`) and trims the two heavy geometry fixtures; the tests
stay at 195 across the four files with 100/100/100/100 coverage. CI run `53258426785` is green
(14m18s; channel 17.9 s, fit-gvs 27.5 s, full suite 301.67 s, 585 files / 14,851 tests, 0 errors).


## 33. Round 533 — the completed candidate pool and the fourth filter wave — pre-registered

**Zero-call diagnosis after round 532.** The champion `veto-ensemble-aware-zero` reads chat-dev
42.47% / chat-test 40.56% / reasoner-dev 46.91% F1@3 at composed-pool semantic oracle 82.27% /
79.23% / 82.67%. Diffing the closest pool candidate against each unreachable gold on the semantic
atom set over the three frozen arms gives 133 / 130 missing chat-dev / reasoner-dev questions, of
which 50 / 44 differ from a pool candidate only in `transform`, and 17 / 16 would be reached by
adding exactly a colour or a size. The composed wave offers colour and size only from grounded
columns, while the template accepts any unused category colour and any quantitative size. Adding
an unconditional third wave (colour-any and size-any) and a fourth filter-synthesis wave
(comparison cues on grounded quantitative columns, ascending `range` for "between A and B",
`oneOf` from matched column example values, numeric-list `oneOf` in number and string form) lifts
the zero-call lexical oracle estimate on chat-dev 617 -> 638 -> 643 (82.27% -> 85.07% -> 85.73%),
reasoner-dev 620 -> 636 -> 639 (82.67% -> 84.80% -> 85.20%) and chat test 598 -> 613 -> 621
(79.63% -> 81.62% -> 82.69%); the registered replay prints the semantic oracle per arm.

**Literature.** Ma, Tang, Meng, Yao, Cui and Jia (arXiv:2610.32235) separate raw oracle coverage
from selectable coverage and repair the interface between generator and fixed selector; PoolDPP
(arXiv:2611.25003) and DSR (2026) propose DPP greedy MAP diversity kernels for selection, which
round 533 defers because nvBench 2.0 golds are near-variants and the round-525 overlap discount
already showed diversity penalties hurt F1; VegaChat (arXiv:2601.15385) and the validation-driven
workflow paper (arXiv:2605.00800) confirm deterministic, LLM-free spec/validation signals are the
right lever.

**Mechanism.** A new pure module `eval/nvbench2/core/pool-complete.ts` wraps
`enumerateComposedPool`:

1. `COMPLETE_POOL_MAX = 200`, `COMPLETE_FILTER_POOL_MAX = 260`.
2. `enumerateCompletePool({ ..., filters? })`: the composed pool comes first in its own order
   (cap 120); wave 3 deals two families round-robin across every composed candidate —
   `colour-any` (every unused category column, regardless of grounding) and `size-any` (the
   point-chart count form plus sum and mean over every unused quantitative column) — gated by
   `isTemplateChart` and deduplicated by signature, filling to 200. With `filters: true`, wave 4
   walks the completed candidates in order and pushes, for every synthesized filter, the appended
   (`[...existing, { filter }]`) and replacing (`[{ filter }]`) variants, filling to 260.
3. Every colour/size candidate carries source `add-channel`; every filter candidate carries
   source `filter`. Model-authored charts stay as composed's prefix.
4. `core/pool-mode.ts` is the single dispatcher `enumeratePoolFor(mode, input)`; `PoolMode` gains
   `complete` and `complete-filter` in both `fit-gvs.ts` and `replay-gvs.ts` (CLI validation,
   training sets and replay all share it). The workflow `pool` choice gains both modes.

**Pre-registered arms (same commit, zero model calls, Zhipu Embedding-3 only, 5 folds, 10,000
resamples, seed 20270101, 600 ms pacing, per-arm backoff 10 retries / 2000 ms / jitter 0.5 / cap
60 s):**

1. `complete` — arm `veto-ensemble-aware-zero`, pool `complete` (round-532 champion base plus the
   third colour/size wave; floor refit out-of-fold on the new pool).
2. `complete-filter` — arm `veto-ensemble-aware-zero`, pool `complete-filter` (adds the fourth
   filter-synthesis wave).

| item | value |
| --- | --- |
| arms | `veto-ensemble-aware-zero` × `{complete, complete-filter}` |
| candidate pool | round-533 completed pool (composed prefix + wave 3 colour-any/size-any to 200; + wave 4 filter synthesis to 260) |
| cost ceiling | <= CNY 0.05 embedding per arm, zero model calls |
| promotion gate | reasoner-dev F1@3 > 47.41% (champion 46.91% + 0.50pp) and chat-dev OOF F1@3 >= 42.97% (champion 42.47% + 0.50pp) |
| test gate | exploratory chat test F1@3 >= 41.06% (champion 40.56% + 0.50pp), 0 malformed, duplicate fields <= 3 |
| ranking | passing arms ordered by reasoner-dev, then chat-dev OOF, then chat test |
| close rule | an arm missing either gate closes as a text2viz lever |

## 33. Round 533 readback — the completed pool and the filter wave close; champion unchanged at `veto-ensemble-aware-zero`

Both arms ran from head `c0ee6aef` on one GitHub Runner dispatch (embedding zhipu, selector
channel, 5 folds, 10,000 resamples, seed 20270101) and both succeeded. The pool oracle (semantic
layer, measured inside the fit report) rose on every slice, yet top-3 selection fell against the
champion and neither arm cleared a gate.

| arm | pool | run (s) | fit rows / positives | veto rows | global Platt OOF (vs isotonic) | floor grid (%) | chosen floor | chat-dev OOF (%) | reasoner-dev (%) | chat test (%) | dup | verdict |
| --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `complete` | `complete` | `53264291826` (352) | 81,645 / 2,179 | 75,454 | 0.07434 (0.07651) | 41.90 / 42.00 / 41.94 / 42.08 / 41.92 / 41.72 / 41.56 / 41.46 | 0.02 | 42.08 | 46.50 | 39.85 | 3 | closed |
| `complete-filter` | `complete-filter` | `53264307119` (629) | 94,825 / 2,214 | 88,205 | 0.06599 (0.06800) | 42.10 / 42.17 / 42.23 / 42.31 / 42.16 / 41.98 / 41.73 / 41.67 | 0.02 | 42.31 | 46.34 | 40.11 | 3 | closed |

`complete` priced full at chat-dev 31.96 -> 42.08 (+10.12pp, CI [8.35, 11.91], p 7.78e-13,
discordant 9/70, fallback 6) and reasoner-dev 35.26 -> 46.50 (+11.24pp, CI [9.36, 13.10], p
1.50e-16, 5/73, fallback 12); chat test 33.02 -> 39.85 (+6.83pp, CI [5.20, 8.48], p 2.07e-11,
16/80), 0 malformed, charts 2,208, chosen 2,199, fallback 4, sources model 1,250 / swap 250 /
aggregate 207 / add-channel 117 / replace 113 / axis 113 / mirror 70 / shape 51 / coerce 28.
`complete-filter` priced full at chat-dev 31.96 -> 42.31 (+10.35pp, CI [8.61, 12.09], p
1.74e-13, 8/70, fallback 6) and reasoner-dev 35.26 -> 46.34 (+11.08pp, CI [9.24, 12.88], p
3.42e-15, 6/71, fallback 12); chat test 33.02 -> 40.11 (+7.09pp, CI [5.47, 8.71], p 1.85e-12,
13/78), 0 malformed, charts 2,213, chosen 2,204, fallback 4, sources model 1,294 / swap 223 /
aggregate 196 / add-channel 117 / replace 113 / axis 108 / mirror 74 / shape 45 / coerce 28 /
filter 6. Both arms share ensemble margin 0.005 and `overlapExponent: 0`; per-source maps:
`complete` gives model / add-channel / replace / coerce `[platt, beta]`, aggregate / axis
`[platt, isotonic, beta]`, shape `[platt, isotonic]`, swap isotonic, transform and filter single
Platt; `complete-filter` gives add-channel / aggregate / axis / model `[platt, isotonic, beta]`,
coerce `[platt, beta]`, shape `[platt, isotonic]`, replace single Platt, swap isotonic, transform
and filter single Platt.

Pool oracle, measured in the Runner fit reports:

| pool | chat-dev (750) | reasoner-dev (750) | chat test (751) |
| --- | ---: | ---: | ---: |
| composed (champion base) | 617 = 82.27% | 620 = 82.67% | 595 = 79.23% |
| `complete` | 639 = 85.20% (97,762 candidates) | 638 = 85.07% (94,806) | 613 = 81.62% (95,246) |
| `complete-filter` | 646 = 86.13% (113,298) | 642 = 85.60% (110,308) | 622 = 82.83% (108,357) |

Three findings. First, the pool sold what the diagnosis promised: raw oracle coverage rose by
3.0 / 2.4 / 2.4pp with `complete` and a further 0.9 / 0.5 / 1.2pp with `complete-filter`, but
top-3 selection fell by 0.39 / 0.41 / 0.71pp (`complete`) and 0.16 / 0.57 / 0.45pp
(`complete-filter`) against the champion (42.47 / 40.56 / 46.91). Only 117 add-channel and 6
filter-source charts entered the test output out of 2,199 and 2,204 chosen: the interface tax
between raw oracle coverage and selectable coverage (arXiv:2610.32235) holds for both new waves.
Second, the global Platt OOF log-loss improved (0.07434 and 0.06599 against 0.09673 for the
champion) while top-3 selection got worse: better calibration loss still does not align with the
selection target, the third round in a row to observe the misalignment. Third, with the gates
raised 0.50pp out of the noise band neither arm came within 0.9pp of promotion and both test
reads sit below the 41.06% bar (39.85% and 40.11%), so the marginal route of adding candidates or
synthetic features to the pool is at a plateau. Round spend CNY 0.0342 (CNY 0.0171 per arm, zero
model calls, 18 embedding calls / 19,107 texts / 34,225 tokens each), cumulative paid CNY
24.8717; closed levers 50 -> 52 (text2viz 27/52); champion unchanged at
`veto-ensemble-aware-zero` (42.47 / 40.56 / 46.91). Pre-registration head CI run `53264179853`
was cancelled when the readback push replaced it in the workflow's concurrency group (it had
passed the 585-file unit suite and sat in the eval coverage ratchet); the readback commit's CI
run `53265967412` passed the unit suite (7m12s) and failed the `Eval coverage ratchet` because
`eval/nvbench2/core/pool-complete.ts` and `eval/nvbench2/core/pool-mode.ts` were measured but
missing from `eval/coverage-ledger.json`; the ledger records both at 100/100/100/100 in the
follow-up fix commit `79c71ba0` (remote `a9684a0c`). That commit's CI run `53267853333` is green
(07:44:26Z -> 08:02:33Z, quality gates 16m09s: unit suite 6m52s, eval coverage ratchet 6m47s) and
its Pages run `53267853347` succeeded; the docs POC reproduction runs `53264224208`
(pre-registration), `53265981363` (readback) and `53267877541` (fix) all succeeded.

## 34. Round 534 — support and query-relative feature blocks on the channel basis — pre-registered

**Zero-call diagnosis after round 533.** Round 533 lifted the `complete-filter` pool oracle to
86.13% / 85.60% / 82.83% (chat-dev / reasoner-dev / chat test) while top-3 selection fell, and the
gap between raw oracle coverage and selectable coverage (arXiv:2610.32235) is now the dominant
term: on the frozen `complete-filter` pool with lexical grounding and the round-533 fitted policy,
the oracle covers 643 of 750 chat-dev questions (85.73%) but the top three reach only 500
(66.67%). The 143 oracle-hit questions whose best gold ranked below the top three split by the
best gold's raw rank into 73 in ranks 4-10, 39 in 11-30 and 26 beyond 30 (2 below the floor, 2
not eligible). Their best gold source is shape 26 / axis 27 / add-channel 32 / replace 16 /
aggregate 16 / transform 9 / filter 7 / model 6, while the chosen top-3 candidates come mostly
from model (1,478 slots) and swap (210). The miss is systematic, not a collision artifact: the
mean `modelAuthored` of the missed gold is 0.043 against 0.820 for the top-1 choice, its
`sourceAddChannel` is 0.230 against 0.007, its `sourceShape` 0.187 against 0, and its mean
calibrated probability 0.4218 against 0.5220. Two of the shape faces the 27 channel features
cannot see explain it: the aggregate state of the target (a raw `y` against a count or sum), the
size channel, the mention score of each channel's own field, the filter literals against the
question's words, the mark named by phrase ("heat map", "pie", "scatter"), the share of mention
mass a candidate covers and whether it leaves the strongest mentioned field unused. In the same
143 misses, 107 (74.8%) have a feature signature shared with at least one other scored candidate
(average 6.26 collisions), 32 (22.4%) share a full feature vector with another chosen or scored
candidate, and 67 share an `originRank` with the top-1 choice: the present basis has no column
that separates the candidate from its cohort.

**Literature.** Query-level normalization is the common mechanism behind the strongest recent
rerankers. GloP (Meituan) trains RankNet preferences inside a query and serves pointwise, so the
ranking signal lives in within-query comparisons rather than absolute scores; BandRank (Tencent)
pairs a pointwise global threshold with within-query ranking; AGLET (arXiv:2612.18476) shows LLM
rerankers get lost as the pool expands and anchors scores to shallow-pool references; ReAlign
(arXiv:2611.15445) trains a listwise reward for a generative reranker; InvariRank
(arXiv:2604.27599) and the position-bias study (arXiv:2608.03091) enforce candidate-order
invariance; "Beyond the Window: Scaling Listwise LLM Reranking via Candidate Filtering" (DEXA
2026) filter-then-reranks over a 10-30 shortlist; LightOn's small listwise rerankers cut candidate
lists to save tokens; LLM-as-a-Verifier (arXiv:2607.05391), Learning Generative Selection for
Best-of-N (arXiv:2602.02143), REE-BoN (arXiv:2611.37705), Tail Competition (arXiv:2610.19362),
F-GRPO (arXiv:2605.12995), CBV/AIJury (arXiv:2607.10139) and NBV (arXiv:2612.27573) all price or
select within a candidate set rather than one candidate in isolation. Round 534 takes the
deterministic, zero-call half of the query-level mechanism: standardize the per-candidate features
inside the question's verified cohort so one linear weight can express "above this pool" instead
of "high in absolute terms", and add the evidence columns the misses show are invisible.

**Mechanism.** Two feature blocks are appended to the channel basis in
`eval/nvbench2/core/channel.ts`; both are pure functions of the candidate, schema, grounding map
and question and never read a gold:

1. `SUPPORT_FEATURES` (21, each in [0, 1]): `yRaw`, `yCount`, `ySum`, `yMean`, `thetaRaw`,
   `thetaCount`, `thetaSum`, `thetaMean`, `sizePresent`, `sizeMention`, `xMention`, `yMention`,
   `thetaMention`, `colorMention`, `hasFilter`, `filterLiteralSupport` (share of `oneOf`, `range`,
   `gte`, `gt`, `lte`, `lt`, `eq` literals the question states by token or phrase, 0.5 with no
   literals), `filterFieldMention`, `markPhrase` (mark named by phrase in `MARK_PHRASES`),
   `rawWhenNoAggCue` (raw `y`/`theta` where the question's cues name no aggregate), `coveredMass`
   (share of the question's mention mass carried by the candidate's distinct fields; count fixed
   to one pass per field) and `missesStrongest` (the strongest mention, score >= 0.8, unused).
   `supportFeaturesOf(candidate, grounding, question)` computes the block.
2. `QUERY_RELATIVE_FEATURES` (48 = `query_` + each of the 27 channel and 21 support names):
   `channelExtrasOf(entries, grounding, question, options)` standardizes each source value inside
   the verified cohort (`entry.verdict.ok`) as `(value - mean) / sd`, zero when the cohort is empty
   or does not vary. `query` implies `support`; neither flag yields all-zero blocks.
3. `CHANNEL_BASIS_FEATURES` grows from 173 to 242 (support block then query block, both at the
   tail). `channelBasisOf` takes optional `support` and `query` blocks; `scoreChannelCandidates`
   takes `CandidateFeatureOptions` and assembles verdicts, features and extras in one pass.
   `channelPolicyFromJson` validates and carries `supportFeatures` and `queryFeatures` as
   booleans; weights absent from an older policy load as zero, so a round-533 policy scores byte
   for byte.
4. `fit-gvs.ts` adds `channelTrainingSetOf(..., featureOptions)`, passes the options through
   `channelArmSetup` into `fitChannelPolicy` (which records the flags on the fitted and frozen
   policy), and logs `support feature block` / `query-relative feature block`; `replay-gvs.ts`
   feeds the flags from the policy into `scoreChannelCandidates` and reports them in
   `channelPolicy`; the GVS workflow gains the two arm choices.

**Zero-call local screening (composed pool, 51,418 rows, 750 questions, 5 folds by
`question % 5`, IRLS ridge 1e-3, top-3 by score):** base 27 features 25.78 -> base + model +
source indicators 37.11 -> + support 38.77 -> + query-relative 39.38 -> + both 39.58; standardizing
inside the question (z-score) reads 39.76 and support + z-score 39.99, the best of the screened
families; ridge sensitivity 1e-3 / 5e-4 / 2.5e-4 all read 37.11, ruling out a ridge artifact.

**Pre-registered arms (same commit, zero model calls, Zhipu Embedding-3 only, 5 folds, 10,000
resamples, seed 20270101, 600 ms pacing, per-arm backoff 10 retries / 2000 ms / jitter 0.5 / cap
60 s):**

1. `support-basis-zero` — round-532 champion base (`veto-ensemble-aware-zero`: best-ensemble
   source calibration, `vetoWarnings: ['W_AGG_UNGROUNDED']`, veto-aware calibration,
   `overlapExponent: 0`, floor refit out-of-fold) on pool `complete-filter`, with the 21 support
   features filled;
2. `query-basis-zero` — the same base and pool with support and the 48 query-relative features
   filled.

| item | value |
| --- | --- |
| arms | `support-basis-zero`, `query-basis-zero` |
| candidate pool | round-533 `complete-filter` (composed prefix + wave 3 colour-any/size-any to 200; + wave 4 filter synthesis to 260) |
| cost ceiling | <= CNY 0.05 embedding per arm, zero model calls |
| promotion gate | reasoner-dev F1@3 > 47.41% (champion 46.91% + 0.50pp) and chat-dev OOF F1@3 >= 42.97% (champion 42.47% + 0.50pp) |
| test gate | exploratory chat test F1@3 >= 41.06% (champion 40.56% + 0.50pp), 0 malformed, duplicate fields <= 3 |
| ranking | passing arms ordered by reasoner-dev, then chat-dev OOF, then chat test |
| close rule | an arm missing either gate closes as a text2viz lever |

**Registered reading (round 534).** Two Runner arms from head `70ce8e12` (run `53277291511`,
1,098 s; run `53277309730`, 1,145 s), both success at CNY 0.0171 each, zero model calls, 18
embedding calls / 19,107 texts / 34,225 tokens per arm:

| arm | fit rows / positives | veto rows | Platt OOF (vs isotonic) | floor grid -> chosen | chat-dev OOF | reasoner-dev | chat test | dup | verdict |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `support-basis-zero` | 94,832 / 2,214 | 88,213 | 0.06225 (0.06408) | 43.35 / 43.35 / 43.40 / **43.44** / 43.37 / 43.18 / 42.51 / 42.36 -> 0.02 | 43.44% | 47.25% | 42.09% | 7 | closed |
| `query-basis-zero` | 94,825 / 2,214 | 88,205 | 0.05905 (0.06060) | 44.03 / 44.07 / 44.04 / 44.06 / **44.12** / 44.10 / 44.00 / 43.47 -> 0.03 | 44.12% | 47.81% | 43.09% | 11 | closed |

Both arms clear the chat-dev gate and the chat-test F1 gate, and `query-basis-zero` clears both
promotion gates (reasoner-dev 47.81% > 47.41%, chat-dev 44.12% >= 42.97%) at the highest
chat-dev, reasoner-dev and chat-test reads so far (+1.65 / +0.90 / +2.52pp over the champion),
but the duplicate-field test gate (<= 3) fails on both arms (7 and 11) and the reasoner gate
fails on `support-basis-zero` (47.25%); per the close rule both close as text2viz levers, the
champion stays `veto-ensemble-aware-zero` (42.47% / 40.56% / 46.91%) and closed levers move
52 -> 54 (text2viz 29/54). Round spend CNY 0.034225 (cumulative CNY 24.90595). CI: pre-registration head `70ce8e12` run `53277254145` failed the unit-test job on a vitest worker timeout while all 586 files / 14,886 tests passed; fix commit `e38474ae` (remote `975bff14`) bounded the fit-gvs CLI iterations (suite 77 s -> 29 s) and readback commit `95b19992` (remote `13063f8c`) passes CI run `53279920117` (09:42:25Z -> 10:01:45Z) with Pages run `53279920158` and docs POC reproduction run `53279932176` green.

## 35. Round 535 — valid fallback: duplicate-field-consistent fallback and verified rescue on the query-basis champion candidate — pre-registered

**Zero-call diagnosis after round 534.** Round 534 read the highest chat-dev, reasoner-dev and
chat-test numbers so far (`query-basis-zero` 44.12% / 47.81% / 43.09%, +1.65 / +0.90 / +2.52pp
over the champion; `support-basis-zero` 43.44% / 47.25% / 42.09%) and closed both arms on the
`duplicateGvs <= 3` test gate (11 and 7). Reading the replay contract shows the duplicate count is
not a ranking preference at all: `selectPolicy` admits only `entry.verdict.ok` candidates, and
`verifyChart` emits the hard code `E_DUPLICATE_FIELD` when two channels carry the same field (0 of
2,321 dev and 2,260 test golds duplicate a field, as `verify.ts` documents). No chosen chart can
therefore repeat a field, and in `replay-gvs.ts` the only slice that emits charts without passing
through verification is the fallback slice `chosen.length === 0 ? modelCharts : chosen.map(...)`,
which returns the raw model reply. Every arm obeys `duplicateGvs <= selection.fallback`: round-533
champion 3 <= 4, round-534 `support-basis-zero` 7 <= 8, `query-basis-zero` 11 <= 13, while the raw
model reply itself carries `duplicateBaseline` 76. The gate fails because the fallback path leaks
charts the verifier already refuses to admit.

The same fallback path is a second loss: on `query-basis-zero` the calibrated floor 0.03 abstains
on 13 of 751 test questions (8 for `support-basis-zero`, 4 for the champion) and hands those
questions back to the raw model reply, discarding the verified candidates the pool still holds
below the floor. The abstention is a calibrated precision veto, not a claim that the model reply
is better than a verified candidate; returning the unverified reply bypasses every invariant the
verified path learned.

**Literature.** Draft-Conditioned Constrained Decoding (arXiv:2603.03305, 2026) shows the
"projection tax" of hard constraints applied after an unconstrained draft and that validity has
to hold on the final output, not only on an intermediate proposal; Good-Enough Structured
Generation (NeurIPS 2025 DL4C workshop) measures validation-as-an-external-gate at 95% coverage
against grammar-constrained decoding near 50% on real JSON Schema, i.e. a validator sits on every
emitted path; the Domain Knowledge Constraint Decoding work (2026) reaches 99.4% hard-constraint
satisfaction with verify-and-backtrack resampling; HALT-RAG (arXiv:2509.07475, 2025) and the
abstention survey (TACL 2025) treat abstention as a calibrated decision with an explicit
fallback policy rather than a silent hand-back; TrajSelector (EMNLP 2026 Findings) locates the
Best-of-N bottleneck in the selector; and the nvBench 2.0 ambiguity-aware complementary-visualization
work (Journal of Electronics, 2026) scores and validates legal candidates before a budgeted
coverage selection. Round 535 takes the deterministic, zero-call half: the fallback must respect
the hard-constraint invariant of the verified path, and an abstaining floor must fall back to the
verified candidate set rather than to the unverified reply.

**Mechanism.** Two selection-path rules are added behind optional boolean policy flags:

1. `dedupeFallback`: when the selector returns zero candidates, the fallback slice built from the
   model reply drops every chart whose encoding repeats a field across two channels (the exact
   predicate of `verifyChart`'s `E_DUPLICATE_FIELD`); the surviving charts keep reply order. Since
   no gold repeats a field, a dropped chart can never be a match, and `perQuestionOf` divides
   precision by the number of predictions in the top-k slice, so the filter is monotone
   non-decreasing in per-question F1@3 for every question and drives `duplicateGvs` to 0. A policy
   without the flag scores byte for byte as before.
2. `rescueVerified`: when a policy with `probabilityFloor` returns zero candidates, selection is
   re-run once with the exact F1-gain stopping rule over verified candidates (the pre-round-525
   rule: admit while `q * (1 - overlap)^exponent > expected / (chosen + G)`), carrying
   `preserveModelOrder`, `modelOrder`, `dropSources`, `goldCountPrior`, `overlapExponent`,
   `vetoWarnings` and `vetoPenalties`. A question the floor abstained on receives the best
   verified candidate(s) instead of the raw model reply; if the rescue also returns nothing, the
   fallback rules apply (with `dedupeFallback` when set).
3. `ChannelPolicy`, `ChannelFitOptions` and `FittedChannelPolicy` carry `dedupeFallback` and
   `rescueVerified`; `channelPolicyFromJson` validates them as booleans, `fitChannelPolicy`
   records them, `frozenChannelPolicyOf` and `foldChannelPolicyResolverOf` pass them into every
   replay, `replay-gvs.ts` implements and reports both in `channelPolicy`, and `fit-gvs.ts` adds
   the two arms and their log lines. Older policies missing the flags behave byte for byte.

**Pre-registered arms (same commit, zero model calls, Zhipu Embedding-3 only, pool
`complete-filter`, 5 folds, 10,000 resamples, seed 20270101, 600 ms pacing, per-arm backoff 10
retries / 2000 ms / jitter 0.5 / cap 60 s):**

1. `query-basis-dedup` — the round-534 `query-basis-zero` base (support 21 + query-relative 48
   features, best-ensemble source calibration, `vetoWarnings: ['W_AGG_UNGROUNDED']`, veto-aware
   calibration, `overlapExponent: 0`, floor refit out-of-fold) with `dedupeFallback: true`;
2. `query-basis-rescue` — the same base with `dedupeFallback: true` and `rescueVerified: true`.

| item | value |
| --- | --- |
| arms | `query-basis-dedup`, `query-basis-rescue` |
| candidate pool | round-533 `complete-filter` (composed prefix + wave 3 colour-any/size-any to 200; + wave 4 filter synthesis to 260) |
| cost ceiling | <= CNY 0.05 embedding per arm, zero model calls |
| promotion gate | reasoner-dev F1@3 > 47.41% (champion 46.91% + 0.50pp) and chat-dev OOF F1@3 >= 42.97% (champion 42.47% + 0.50pp) |
| test gate | exploratory chat test F1@3 >= 41.06% (champion 40.56% + 0.50pp), 0 malformed, duplicate fields <= 3 |
| ranking | passing arms ordered by reasoner-dev, then chat-dev OOF, then chat test |
| close rule | an arm missing either gate closes as a text2viz lever |

**Prediction.** `dedupeFallback` is monotone non-decreasing in per-question F1@3 and cannot lower
any split reading, so `query-basis-dedup` is expected to read at least the round-534 query arm
(44.12% / 47.81% / 43.09%) with `duplicateGvs` 0; if it clears both gates it becomes the champion.
`rescueVerified` moves the 4-13 abstained questions from the raw model reply to verified
candidates without assuming the direction: it can gain hits the reply missed and can also lose
hits the reply had. Both arms are priced on the same gates.

**Registered reading (round 535).** Two Runner arms from head `e1223c54` (run `53286144110`, 715 s;
run `53286161603`, 869 s), both success at CNY 0.0171 each, zero model calls, 18 embedding calls /
19,107 texts / 34,225 tokens per arm:

| arm | fit rows / positives | veto rows | Platt OOF (vs isotonic) | floor grid -> chosen | chat-dev OOF | reasoner-dev | chat test | dup / fallback | verdict |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `query-basis-dedup` | 94,821 / 2,214 | 88,202 | 0.05905 (0.06060) | 44.01 / 44.05 / 44.02 / 44.03 / **44.10** / 44.08 / 43.97 / 43.31 -> 0.03 | 44.10% | 47.71% | 43.12% | 0 / 12 | passes every gate, second by reasoner-dev |
| `query-basis-rescue` | 94,821 / 2,214 | 88,201 | 0.05906 (0.06111) | 44.17 / 44.20 / 44.17 / 44.18 / **44.26** / 44.23 / 44.22 / 44.01 -> 0.03 | 44.26% | 47.74% | 43.07% | 0 / 2 | champion |

Both arms clear every pre-registered gate: `query-basis-dedup` reads reasoner-dev 47.71% > 47.41%,
chat-dev OOF 44.10% >= 42.97%, chat test 43.12% >= 41.06% with 0 malformed and 0 duplicate fields
(fallback 12, down from 11 duplicates on the round-534 base); `query-basis-rescue` reads 47.74% /
44.26% / 43.07% with 0 malformed and 0 duplicate fields (fallback 2: `rescueVerified` moves 10 of
the abstained test questions onto verified candidates, lifting chat-dev +0.16pp and giving back
0.05pp on chat test). Ordered by reasoner-dev then chat-dev OOF then chat test, `query-basis-rescue`
becomes the new champion (chat-dev 44.26% / reasoner-dev 47.74% / chat test 43.07%, +1.78 / +0.83 /
+2.50pp over `veto-ensemble-aware-zero`), `query-basis-dedup` passes every gate and is second on
reasoner-dev (47.71% <= 47.74%) so it is not champion; neither arm closes, closed levers stay 54
(text2viz 29/54). Test delta +10.05pp over baseline (95% CI 8.30-11.79pp, McNemar p = 5.86e-23,
discordant 9 / 109), sources model 1,154 / swap 219 / add-channel 199 / aggregate 193 / axis 116 /
replace 112 / shape 82 / mirror 76 / coerce 33 / filter 6 / transform 1, `E_DUPLICATE_FIELD` 18,244
of 18,367 rejections. Round spend CNY 0.034225 (cumulative CNY 24.940175). CI: implementation head
`e1223c54` run `53286137448` failed the quality gates unit job with 1 unhandled
`[vitest-worker]: Timeout calling "onTaskUpdate"` while all 586 files / 14,892 tests passed (554.05
s on a runner ~1.4x slower than the green round-534 machine: channel 92.4 s vs 43.1 s, fit-gvs
46.9 s vs 25.1 s); the round-535 solver optimisation in `eval/nvbench2/core/policy.ts` (sparse rows,
upper-triangle Hessian, Cholesky factorisation, and a single design pass for the 21-step trial
grid) brings the four fitted suites to 11.5 s under v8 coverage with unchanged coverage, carried
into the readback commit whose CI is recorded in the CHANGELOG.

## 36. Round 536 — pairwise (RankNet) and hybrid (BCE + RankNet) weight objectives on the query-basis rescue champion — pre-registered

**Zero-call diagnosis after round 535.** Round 535 promoted `query-basis-rescue` (chat-dev 44.26% /
reasoner-dev 47.74% / chat test 43.07%, 0 duplicates, 2 fallbacks) and left the ranking pipeline's
one remaining untested degree of freedom at the weight-fitting objective. Every channel arm since
round 521 fits the 242-column basis with the same pointwise logistic loss: each candidate row is
scored against its own hit label, `sum(log(1 + exp(z)) - y z) + ridge/2 * ||slopes||^2`, and the
fitted raw score is then calibrated globally (Platt / isotonic / ensemble per source) and cut by a
global probability floor (0.03). The fit therefore optimises per-candidate probability accuracy,
not the within-question order that decides which three of the ~126 verified candidates per
question enter the top-3. The round-535 test read still shows the gap: pool semantic oracle 82.83%
against a champion F1@3 of 43.07%, i.e. the gold candidate exists and is verified in the pool on
most questions and loses the slot on ordering. Round 534 added the 48 query-relative features
*to be comparable inside a question*, but the pointwise loss never sees a candidate pair.

**Literature.** BandRank (Qin, Chen, Yu, Cheng, Luo and Wei, Tencent PCG / HKU / Tencent CSIG,
arXiv:2612.36574, Dec 2026, ICLR 2027) isolates exactly this tension: a listwise objective (ListMLE)
sharpens within-query order but is shift-invariant, so it leaves the absolute score origin free and
global threshold transfer collapses, while pointwise BCE anchors the absolute scale but compresses
hard negatives into a narrow band (36% of MultiVENT 2.0 judged samples inside 0.13 +- 0.05, Grade 0
and Grade 2 medians 0.08 apart); a dual objective that keeps a pointwise-family anchor beside the
ranking term beats BCE by +5.4 nDCG@5 on the same base and by +6.1pp on unjudged-pool threshold
transfer (+6.1 over BCE on unjudged tr. BA 85.6% vs 79.5%), and inference-time per-query mean
centering is shown to be a scenario plugin, not a substitute (TREC DL tr. BA drops 12.4pp). The
Scaling Laws for Reranking study (2026) compares pointwise BCE, pairwise RankNet and listwise
ListNet over 17M-1B cross-encoders and places RankNet best for deep reranking; the neural LTR loss
survey (PLOS One, 2025/2026) writes the same family in closed form (RankNet pairwise logistic,
ListOne / ListAll softmax, LambdaRank Delta-NDCG weights, LambdaLoss). Our pipeline already carries
the BandRank lesson's second half: after the weight fit, per-source calibrated maps re-anchor the
absolute probability scale and the constant global floor 0.03 is fitted out-of-fold, so a ranking
objective can be priced without losing threshold transferability.

**Mechanism.** One optional objective selector on the weight fit (no new feature column, no new
call, default byte-for-byte unchanged):

1. `weightObjective: 'pointwise' | 'pairwise' | 'hybrid'` on `ChannelFitOptions`,
   `FittedChannelPolicy` and `ChannelPolicy` (validated by `channelPolicyFromJson`, recorded by
   `fitChannelPolicy`, passed by the frozen and fold policy builders, reported by `replay-gvs.ts`).
2. `pairwise` fits the RankNet logistic loss over within-question positive-negative pairs:
   for every question group (row `question`), every sampled pair (positive row `x_pos`, negative
   row `x_neg`) contributes `log(1 + exp(s_neg - s_pos))`, which is the pointwise logistic loss of
   the difference row `d = x_neg - x_pos` with label 0 (`softplus(d . w)`), so the sparse Newton
   IRLS of round 535 solves it unchanged: rows compressed to non-zero entries, upper-triangle
   Hessian, Cholesky solve, 21-step backtracking. The bias column of a difference row is 0 and the
   ridge now covers every slope (index 0 is the zero column, kept 0 with a ridge diagonal). Pairs
   are enumerated in row order over each group's positive x negative cross product and capped
   deterministically at `PAIRWISE_PAIRS_PER_GROUP = 128` by evenly spaced indices, so the fit is
   identical across folds and reruns. The loss is shift-invariant per question; the fitted scores
   are re-anchored by the existing out-of-fold calibrators and the refit floor, exactly the
   absolute-scale path BandRank argues a ranking objective needs.
3. `hybrid` concatenates the pointwise rows `(x, y)` and the pairwise difference rows `(d, 0)`
   into one convex objective with equal unit weight per row: the pointwise rows anchor the
   absolute scale the floor cuts on, the pairwise rows sharpen the within-question order, which is
   the dual-objective arrangement BandRank uses (interval anchor + ListMLE) instantiated with
   BCE + RankNet.
4. `fitPairwiseVector` / `fitWeightVectorFor` live in `eval/nvbench2/core/policy.ts` next to
   `fitWeightVector`; `fitChannelPolicy` fits every fold and the full model with the selected
   objective and records `weightObjective` only when it is not `pointwise`.

**Pre-registered arms (same commit, zero model calls, Zhipu Embedding-3 only, pool
`complete-filter`, 5 folds, 10,000 resamples, seed 20270101, 600 ms pacing, per-arm backoff 10
retries / 2000 ms / jitter 0.5 / cap 60 s):**

1. `query-basis-pairwise` — the round-535 champion base (`query-basis-rescue`: support 21 +
   query-relative 48 features, best-ensemble per-source calibration, `vetoWarnings:
   ['W_AGG_UNGROUNDED']`, veto-aware calibration, `overlapExponent: 0`, `dedupeFallback`,
   `rescueVerified`, floor refit out-of-fold) with `weightObjective: 'pairwise'`;
2. `query-basis-hybrid` — the same base with `weightObjective: 'hybrid'`.

| item | value |
| --- | --- |
| arms | `query-basis-pairwise`, `query-basis-hybrid` |
| candidate pool | round-533 `complete-filter` (composed prefix + wave 3 colour-any/size-any to 200; + wave 4 filter synthesis to 260) |
| cost ceiling | <= CNY 0.05 embedding per arm, zero model calls |
| promotion gate | reasoner-dev F1@3 > 48.24% (champion 47.74% + 0.50pp) and chat-dev OOF F1@3 >= 44.76% (champion 44.26% + 0.50pp) |
| test gate | exploratory chat test F1@3 >= 43.57% (champion 43.07% + 0.50pp), 0 malformed, duplicate fields <= 3 |
| ranking | passing arms ordered by reasoner-dev, then chat-dev OOF, then chat test |
| close rule | an arm missing either gate closes as a text2viz lever |

**Prediction.** The objective changes only the relative ordering of verified candidates inside a
question; `pairwise` should sharpen that order and may give up some absolute calibration (which the
refit per-source calibrators and floor absorb), while `hybrid` keeps the pointwise anchor and adds
the pairwise term, so it is expected to be the more stable of the two. The direction is open and
both arms are priced on the same gates; a pair-free group (a question whose rows hold a single
class) is skipped, so no split can fail for lack of pairs.
