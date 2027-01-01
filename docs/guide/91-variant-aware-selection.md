# Variant-aware selection floor on nvBench 2.0

Round 525 replaces the round-504 F1 stopping threshold with a calibrated probability floor fitted
out-of-fold on chat-dev. Nothing else changes: same composed candidate pool (120 candidates), same
166-feature channel basis and 167 weights, same calibrator, same four rosters, same gates. The
registered reading lives in `docs/design/nvbench2-gvs-preregistration.md` §25.

## Why the stopping rule leaves hits behind

The corpus's golds are near-variants of each other: every dev question carries 2 to 5 gold charts
(311 / 169 / 158 / 112 questions, mean 3.09) and 95.1% of golds that share a mark differ from a
sibling on one channel. Round 504's stopping rule admits a candidate only when

```
q * (1 - overlap) > expected / (chosen + G)
```

with `q` the calibrated hit probability, `overlap` the largest similarity to an already chosen chart,
`expected` the accumulated gains and `G` the gold-count prior (3). The `(1 - overlap)` factor prices a
near-variant of an already chosen chart at almost nothing — yet in this corpus a near-variant is
exactly the second guess that reaches a second gold.

A zero-call decomposition of the round-524 champion (lexical grounding, composed pool) over the three
frozen arms reads, per arm: always-hit / gained / regressed / ranked (a verified gold exists in the
pool but was not selected) / unreachable:

| arm | always-hit | gained | regressed | ranked | unreachable |
| --- | ---: | ---: | ---: | ---: | ---: |
| chat-dev | 402 | 62 | 34 | 119 | 133 |
| reasoner-dev | 428 | 51 | 24 | 117 | 130 |

A perfect ranker over the same verified candidates would read 66.37% (chat-dev) and 66.08%
(reasoner-dev) against the selector's 38.16 / 40.15. Sweeping the stopping prior `G` with the frozen
policy moves chat-dev F1@3 from 38.16 (`G` = 3) through 39.93 (4), 40.39 (6), 40.96 (10) and 41.07
(30) to 40.90 (always fill three); reasoner-dev moves 40.15 → 42.24 → 42.97 → 43.51 → 43.95 → 43.63.
Admitting any candidate whose calibrated probability clears an absolute floor `tau` reads chat-dev
41.47 at `tau` 0.01 and 41.54 at 0.02, reasoner-dev 44.40 and 44.53; `tau = 0` (fill three) is worse
(41.29 / 44.17) and `tau = 0.08` drops again (41.10 / 43.98).

## The mechanism

1. **`core/policy.ts`** — `SelectionOptions.probabilityFloor`. When set, each remaining slot takes
   the verified candidate with the largest overlap-discounted gain `p * (1 - overlap)` among those
   whose calibrated `p >= floor`; selection stops when no candidate reaches the floor or the best
   gain is not positive. Ties keep the round-504 order (higher `p`, then lower id). The preserve
   step (`preserveModelOrder`) is unaffected. Without the option the round-504 rule runs byte for
   byte, so every earlier policy replays identically.
2. **`core/channel.ts`** — `ChannelPolicy.probabilityFloor` is optional; `channelPolicyFromJson`
   accepts an absent key, a non-negative finite number, and refuses anything else. A round-521–524
   policy loads unchanged and selects with its original rule.
3. **`fit-gvs.ts`** — `CHANNEL_PROBABILITY_FLOORS = [0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]`
   is the pre-registered grid. `chooseProbabilityFloor` replays the chat-dev out-of-fold `full`
   roster at every grid point and keeps the highest OOF F1@3 (an exact tie keeps the larger floor).
   The chosen floor is frozen into the policy JSON, applied to every roster price, logged and
   reported as `floor: { floor, prices }`.
4. **`replay-gvs.ts`** reports `channelPolicy.probabilityFloor` when set.

## Design-time reading (offline lexical grounding, not the registered reading)

`fit-gvs.ts --embedding off --pool composed --selector channel`: 54,350 rows / 2,097 positives, Platt
chosen (OOF log-loss 0.0948 vs isotonic 0.0977), gold prior 3. The floor grid reads 0.4105 / 0.4118
/ 0.4123 / 0.4116 / 0.4109 / 0.4105 / 0.4091 / 0.4050, so 0.01 is chosen; the plateau from 0 to 0.03
is within 0.15pp. Roster prices:

| roster | chat-dev OOF | reasoner-dev | mean delta |
| --- | --- | --- | ---: |
| `full` | 31.96 -> 41.23 (+9.27pp, p 1.95e-9, 17/73) | 35.26 -> 44.22 (+8.96pp, p 1.02e-12, 10/72) | +9.11pp |
| `preserve` | +1.01pp | +3.30pp | +2.16pp |
| `preserve-score` | +4.76pp | +7.16pp | +5.96pp |
| `model-rerank` | +4.30pp | +4.09pp | +4.20pp |

`full` clears every dev-gate clause and is frozen. 0 malformed, duplicate fields 33 -> 6 (chat-dev)
and 0 -> 0 (reasoner-dev), fallback 5 / 12. The same pipeline without the floor read 38.81 / 42.80
(round 524), so the floor alone adds +2.42 / +1.42pp at zero extra spend.

## Registered reading (Runner run 53153009548, semantic embeddings, composed pool)

The pinned arms were read on GitHub Runner with `embedding: zhipu`, `pool: composed`,
`selector: channel`, folds 5, resamples 10000, seed 20270101 in 308 s: 55,227 rows / 2,097 positives,
Platt calibration (OOF log-loss 0.0935 vs isotonic 0.0970), gold prior 3, 167 weights, embedding
spend CNY 0.0171 (18 calls / 19,107 texts / 34,225 tokens) and zero model calls. The fitted floor is
`0.03`; the chat-dev out-of-fold `full` grid reads 40.03 / 40.13 / 40.11 / 40.18 / **40.24** / 40.06 /
40.07 / 39.97% over `[0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]`.

| roster | chat-dev OOF | reasoner-dev | mean delta |
| --- | ---: | ---: | ---: |
| `full` (frozen) | 31.96 -> 40.24 (+8.28pp, CI [6.41, 10.11], p 8.4e-8, 18/67) | 35.26 -> 43.98 (+8.72pp, CI [6.78, 10.61], p 1.8e-12, 10/71) | **+8.50pp** |
| `preserve` | +1.14pp | +3.41pp | +2.27pp |
| `preserve-score` | +4.75pp | +7.27pp | +6.01pp |
| `model-rerank` | +4.16pp (p 0.625) | +4.10pp (p 0.125) | +4.13pp |

Exploratory chat test: 33.02 -> 38.58 (+5.56pp, CI [3.88, 7.26], p 3.8e-11, discordant 21/89), 0
malformed, duplicate fields 76 -> 7, charts 2,124 -> 2,201. Every pre-registered clause in §25 of
the pre-registration passes, so the champion reading is re-derived to **chat-dev 40.24% / chat-test
38.58% / reasoner-dev 43.98% F1@3**. Against the round-524 champion at the same pool, basis and
semantic tier that is +2.09 / +1.83 / +3.01pp, so the variant-aware floor is a confirmed lever.
