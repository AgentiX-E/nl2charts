# Exploration: zero-call node-identity restoration on the round-487 identity failures (round 490)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**, 690 wrong and
46 engine-error. Round 488 bucketed the 690 wrong answers without a model call: **153 of them
(22.17%) are `identity-collapse`** — the human query dedups or groups by a whole node variable while
the prediction does it on a projected scalar property, merging homonyms or double-counting
multiplicities.

Round 490 asks an exploratory question: **can those 153 identity failures be repaired without a model
call, by restoring the node identity the prediction collapsed?**

This round is exploratory: it freezes the rule family and measures the readout, but registers no
bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/identity-repair.ts`) and the workflow (`.github/workflows/graph-identity-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target bucket | `identity-collapse` (round-488 classifier) |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 153 wrong questions (movie 25, politics 9, fictional_character 60, geography 18, company 25, nba 12, flight_accident 4) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/identity-repair.ts` (`pnpm bench:graph:identity-repair`) |
| workflow | `.github/workflows/graph-identity-repair.yml` |
| untouched | the 1,612 baseline passes, the other 500 wrong questions, and all 46 engine-errors |

## Rules

Every target query is parsed into top-level clauses, and only the final `RETURN` or the last
aggregate `WITH` is considered. A query is rewritten only when every grouping item is
`<variable>.<property>` (optionally aliased), all grouping items name the same variable, that
variable is bound as a node in a `MATCH` or `OPTIONAL MATCH` pattern, and no `UNION` is present.
Otherwise the query is left unchanged and reported as `unchanged`.

| rule | shape matched | rewrite |
| --- | --- | --- |
| `with-distinct-node` | final `RETURN DISTINCT x.p...` with no aggregate and no `WITH` | `WITH DISTINCT x RETURN x.p...` |
| `group-by-node` | final aggregate `RETURN [DISTINCT] x.p..., agg(...) [AS alias]` with no `WITH` | `WITH x, agg(...) AS alias RETURN x.p..., alias` |
| `with-aggregate-group-by-node` | aggregate `WITH [DISTINCT] x.p AS alias, agg(...)` | add `x` as a grouping key beside the existing items |

The rewrite preserves the projected columns and the aggregate expressions; it only restores the node
as the dedup/grouping key instead of its scalar property. Unaliased aggregates get a deterministic
local alias (`_agg0`, `_agg1`, ...) in the intermediate `WITH` and keep that alias in the `RETURN`.
No gold query, gold literal or reference answer enters any rule.

## Scoring and invariants

Every rewritten statement is executed once on the same store and scored with the same `rowsAgree`
rule and the same `orderMatters` rule (the gold query has an `ORDER BY`) as the benchmark. A
rewritten statement that agrees is `fixed`; one that executes and disagrees is `still-wrong`; one
that throws is `engine-error`; a query no rule matches stays `unchanged` and is never executed.
Passing questions are never selected, so the paired comparison with the baseline has zero losses by
construction.

The per-graph target counts are frozen in `TARGET_BY_GRAPH` and checked by both `selectIdentityTargets`
and `mergeIdentityReports`; a wrong number refuses before any query runs.

## Observed exploration readout

Measured on the round-487 official-protocol baseline (run `52907874133`, 1,612 / 2,348 = 68.6542%
EX): **86 of the 153 fixed**, 153 rewritten, 67 still wrong, 0 engine-error. Pooled **1,698 / 2,348
= 72.3169% EX**, +3.66pp, paired exact McNemar 86:0, p = 2.58e-26. Cost **CNY 0.00**.

| graph | identity failures | rewritten | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 25 | 25 | 12 | 65.71% | 69.16% |
| fictional_character | 60 | 60 | 17 | 60.52% | 64.94% |
| flight_accident | 4 | 4 | 2 | 86.24% | 87.30% |
| geography | 18 | 18 | 16 | 66.67% | 71.04% |
| movie | 25 | 25 | 25 | 72.82% | 79.05% |
| nba | 12 | 12 | 7 | 67.41% | 70.00% |
| politics | 9 | 9 | 7 | 69.23% | 71.03% |
| **pooled** | **153** | **153** | **86** | **68.65%** | **72.32%** |

By rule: `with-distinct-node` 44/100, `group-by-node` 41/52, `with-aggregate-group-by-node` 1/1.
By co-feature in the round-488 classifier: the 94 cases whose only feature is `identity-collapse`
fix 81; the 55 that also carry `relationship-role-same-label` fix 5; the 4 with `property-mismatch`
fix 0.

The remaining 67 failures are not repaired by identity restoration: 50 carry the same-label
relationship direction defect (the query reverses an edge between two nodes of the same label), 7 of
the 13 clean failures compare a string date property against `date(...)` in the simplekg store, and
the rest differ in filters, connectivity or direction. Stacked with the round-489 literal repair
(disjoint primary buckets, zero overlap), the two zero-call stages would read **1,777 / 2,348 =
75.68% EX** (+7.03pp).

## What the outcome can and cannot claim

It can claim that the node-identity rules, applied only to the frozen 153-question identity-collapse
bucket and scored on the same store with the same rule, repair 86 questions with zero losses and zero
model calls. It cannot claim a pre-registered verdict (no bar was registered this round), a change to
the official zero-shot protocol reading of 68.65%, or a causal share of the gap to the 91.52%
combined arm. The remaining 67 failures are headroom for other mechanisms, not a failure of the
identity mechanism on the queries it can parse.
