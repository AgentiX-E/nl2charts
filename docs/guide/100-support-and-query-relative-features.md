# Support and query-relative feature blocks on the channel basis

Round 533 lifted the `complete-filter` pool oracle to 86.13% / 85.60% / 82.83% (chat-dev /
reasoner-dev / chat test) while top-3 selection fell, repeating the interface tax between raw
oracle coverage and selectable coverage. Round 534 keeps the winning pool and the round-532
champion base and goes after the ranking surface directly: a zero-call diagnosis shows 143
chat-dev questions whose oracle gold is in the pool but ranks below the top three, and the 27
channel features of the existing basis have no column for the faces those misses differ on.

## Zero-call diagnosis

On the frozen `complete-filter` pool with lexical grounding and the round-533 fitted policy, the
oracle covers 643 of 750 chat-dev questions (85.73%) and the top three reach 500 (66.67%). Among
the 143 oracle-hit selection misses, the best gold's raw rank is 4-10 for 73 questions, 11-30 for
39 and 31+ for 26 (2 below the floor, 2 not eligible). Their source mix is shape 26 / axis 27 /
add-channel 32 / replace 16 / aggregate 16 / transform 9 / filter 7 / model 6, while the chosen
top three are dominated by model charts (1,478 slots) and swap edits (210). The missed gold has
mean `modelAuthored` 0.043 against 0.820 for the top-1 choice, `sourceAddChannel` 0.230 against
0.007 and `sourceShape` 0.187 against 0; its mean calibrated probability is 0.4218 against 0.5220.
In the same 143 misses, 107 (74.8%) share a feature signature with another scored candidate
(6.26 collisions on average), 32 (22.4%) share a full feature vector, and 67 share an `originRank`
with the top-1 choice: the basis cannot tell the candidate apart from its cohort.

## What the literature says

| source | mechanism | what round 534 takes |
| --- | --- | --- |
| GloP (Meituan) | trains RankNet preferences inside a query while serving pointwise | the ranking signal lives in within-query comparisons, not absolute levels |
| BandRank (Tencent) | pointwise global threshold paired with within-query ranking | combine an absolute threshold (the floor) with query-relative scores |
| AGLET, arXiv:2612.18476 | anchor-guided tuning for expansion-robust LLM reranking; larger pools lose the signal | explains why pool growth alone failed; the selector needs cohort-relative evidence |
| ReAlign, arXiv:2611.15445 | listwise reward with a generative reranker | listwise scoring, deferred here because it needs a model call |
| InvariRank, arXiv:2604.27599; position-bias study, arXiv:2608.03091 | enforce candidate-order invariance in listwise reranking | deterministic standardization is order-invariant by construction |
| *Beyond the Window: Scaling Listwise LLM Reranking via Candidate Filtering*, DEXA 2026 | filter-then-rerank over a 10-30 shortlist | selection-side evidence should be fed to the existing linear scorer rather than a new LLM stage |
| LightOn rerankers | small listwise models cut candidate lists to save tokens | zero-call features are the cheapest way to shrink the effective window |
| LLM-as-a-Verifier, arXiv:2607.05391; Best-of-N selection, arXiv:2602.02143; REE-BoN, arXiv:2611.37705; Tail Competition, arXiv:2610.19362; F-GRPO, arXiv:2605.12995; CBV/AIJury, arXiv:2607.10139; NBV, arXiv:2612.27573 | set-level verification, selection and reward shaping over candidate cohorts | confirms that cohort-relative scoring is the current frontier; this round takes the deterministic half |

## The two feature blocks

The channel basis in `eval/nvbench2/core/channel.ts` grows from 173 to 242 columns; the new
blocks sit at the tail and stay zero unless asked for, so earlier frozen policies load and score
byte for byte (missing weight keys default to zero).

### 21 support features (`SUPPORT_FEATURES`)

`supportFeaturesOf(candidate, grounding, question)` computes them from the candidate, schema,
grounding map and question only — never from a gold:

| feature | meaning |
| --- | --- |
| `yRaw`, `yCount`, `ySum`, `yMean` | aggregate state of the `y` channel (a raw field or an aggregate; one-hot over the four states) |
| `thetaRaw`, `thetaCount`, `thetaSum`, `thetaMean` | the same four states for `theta` |
| `sizePresent` | whether the candidate carries a `size` channel |
| `sizeMention`, `xMention`, `yMention`, `thetaMention`, `colorMention` | grounding mention score of the field on each channel (0 when the channel has no field) |
| `hasFilter` | whether the transform list has at least one filter object |
| `filterLiteralSupport` | share of filter literals (`oneOf`, `range`, `gte`, `gt`, `lte`, `lt`, `eq`) the question states as a token (number) or phrase (string); 0.5 when the filter has no literals |
| `filterFieldMention` | mean mention score of the filter fields that are strings |
| `markPhrase` | 1 when the question names the candidate's mark by phrase ("bars", "line", "trend", "scatter", "bubble", "heat map", "pie", "arc", "donut", "box plot") |
| `rawWhenNoAggCue` | 1 when `y` or `theta` is raw and the question's cues name no aggregate |
| `coveredMass` | share of the question's total mention mass carried by the candidate's distinct fields (each field counted once) |
| `missesStrongest` | 1 when the strongest mention (score >= 0.8) is not used by any channel |

### 48 query-relative features (`QUERY_RELATIVE_FEATURES`)

`channelExtrasOf(entries, grounding, question, options)` standardizes each of the 27 channel and
21 support values inside the question's verified cohort (`entry.verdict.ok`) as
`(value - mean) / sd`; a feature with no variance in the cohort scores zero, and an empty cohort
zeros the whole block. `query` implies `support`; asking for neither returns all-zero blocks.
`scoreChannelCandidates(candidates, schema, grounding, question, weights, options)` computes
verdicts, channel features and extras in one pass and packs the basis.

### Policy and pipeline wiring

- `ChannelPolicy`, `ChannelFitOptions` and `FittedChannelPolicy` carry boolean `supportFeatures`
  and `queryFeatures` flags; `channelPolicyFromJson` rejects non-boolean values and carries them,
  and `fitChannelPolicy` records them when the options are true.
- `fit-gvs.ts` adds `channelTrainingSetOf(..., featureOptions)`, the `support-basis-zero` and
  `query-basis-zero` arms, two log lines and report fields; `replay-gvs.ts` feeds the flags from
  the loaded policy into the scorer and reports them; the GVS workflow offers both arms.

## Zero-call local screening

On the composed pool (51,418 rows, 750 questions, 5 folds by `question % 5`, IRLS ridge 1e-3,
top-3 by score) the feature families separate monotonically:

| feature set | F1@3 (%) |
| --- | ---: |
| base 27 channel features | 25.78 |
| + `modelAuthored` + 10 source indicators | 37.11 |
| + 21 support features | 38.77 |
| + 48 query-relative features | 39.38 |
| + support and query-relative | 39.58 |
| question-level z-score (screened variant) | 39.76 |
| support + question-level z-score | 39.99 |

Ridge sensitivity at 1e-3 / 5e-4 / 2.5e-4 all read 37.11, so the gain is not an artifact of the
ridge strength. The registered Runner reading evaluates the two arms on the full `complete-filter`
pool and is the authoritative number.

## Arms, gates and cost

Both arms keep the round-532 champion base (`veto-ensemble-aware-zero`: best-ensemble source
calibration, `vetoWarnings: ['W_AGG_UNGROUNDED']`, veto-aware calibration, ensemble margin 0.005,
`overlapExponent: 0`, probability floor refit out-of-fold) on pool `complete-filter`:

1. `support-basis-zero` — fills the 21 support features;
2. `query-basis-zero` — fills the support block and the 48 query-relative features.

Promotion bar: reasoner-dev F1@3 > 47.41% (champion + 0.50pp) and chat-dev OOF F1@3 >= 42.97%
(champion + 0.50pp). Test gate: chat test F1@3 >= 41.06% (champion + 0.50pp), 0 malformed,
duplicate fields <= 3. Per-arm embedding spend <= CNY 0.05, zero model calls, one frozen-workflow
dispatch.

## Registered readings (round 534)

Both Runner arms from head `70ce8e12` (run `53277291511`, 1,098 s; run `53277309730`, 1,145 s)
succeeded at CNY 0.0171 each with zero model calls and 18 embedding calls / 19,107 texts /
34,225 tokens per arm.

| arm | fit rows / positives | floor -> chosen | chat-dev OOF | reasoner-dev | chat test | duplicates | verdict |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `support-basis-zero` | 94,832 / 2,214 | 0.02 (grid 43.35 / 43.35 / 43.40 / 43.44 / 43.37 / 43.18 / 42.51 / 42.36) | 43.44% | 47.25% | 42.09% | 7 | closed |
| `query-basis-zero` | 94,825 / 2,214 | 0.03 (grid 44.03 / 44.07 / 44.04 / 44.06 / 44.12 / 44.10 / 44.00 / 43.47) | 44.12% | 47.81% | 43.09% | 11 | closed |

Both arms clear the chat-dev gate (>= 42.97%) and the chat-test F1 gate (>= 41.06%), and
`query-basis-zero` clears both promotion gates (reasoner-dev 47.81% > 47.41%) at the highest
chat-dev, reasoner-dev and chat-test reads so far (+1.65 / +0.90 / +2.52pp over the champion),
but both exceed the duplicate-field test gate (<= 3) and `support-basis-zero` misses the
reasoner gate (47.25%). Per the close rule both close as text2viz levers (closed levers
52 -> 54, text2viz 29/54); the champion stays `veto-ensemble-aware-zero`. Round spend CNY
0.034225, cumulative paid CNY 24.90595.
