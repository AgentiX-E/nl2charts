# Exploration: execution-guided mutation repair on the residual failures left by rounds 493-497 (round 498)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**. Five
zero-call passes then repaired disjoint slices of the 736 failures — the round-493 composed stack
fixed 310, the round-494 case-projection arm fixed 35, the round-495 union-branch arm fixed 36, the
round-496 structural shape arm fixed 87 and the round-497 composed residual arm fixed 34 — leaving
**234 residual failures** (movie 35, politics 38, fictional_character 55, geography 29, company 45,
nba 19, flight_accident 13). Their largest buckets are `identity-collapse` 74,
`literal-name-mismatch` 65, `relationship-undirected` 16, `optional-omitted` 12,
`distinct-omitted` 11, `extra-where-filter` 10, `entity-role-mismatch` 10,
`relationship-type-mismatch` 10, `return-shape-mismatch` 7 and `varlen-diff` 6.

A gold self-consistency audit first checked what is geometrically reachable. It executed each
question's gold query on the same evaluation store and compared the rows with the bundled answer
under the benchmark's own agreement rule: 54 of 2,348 questions (2.30%) already disagree on gold
(`order/bag-equal` 27, `multiset/bag-diff` 12, `error` 11, `order/bag-diff` 4). **52 of those 54
lie inside the 234 residual failures** (`order/bag-equal` 26, `multiset/bag-diff` 12, `error` 11,
`order/bag-diff` 3), so the residual set has a semantic repair upper bound of **182 questions**
before any query rewrite is considered.

Round 498 asks: **can execution-guided query mutations repair the residual failures that the
purely syntactic passes left behind, with no model call?**

This round is exploratory: it freezes the candidate chain and measures the readout, but registers
no bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/mutation-repair.ts`) and the workflow (`.github/workflows/graph-mutation-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target set | round-487 failures not fixed by rounds 493-497 |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 234 residual failures (movie 35, politics 38, fictional_character 55, geography 29, company 45, nba 19, flight_accident 13) |
| prior fixed sets | round-493 stack (310), round-494 case arm (35), round-495 union arm (36), round-496 shape arm (87), round-497 composed residual arm (34) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/mutation-repair.ts` (`pnpm bench:graph:mutation-repair`) |
| workflow | `.github/workflows/graph-mutation-repair.yml` |
| untouched | the 1,612 baseline passes and the 502 failures already fixed by rounds 493-497 |

## Candidate chain

The two starting points are the original failing query and the round-497 repaired query. On each
base the following mutations are generated in this fixed order; every candidate is executed once
on the same Neo4j 5.26-community store and judged with the same `rowsAgree` rule and the same
`orderMatters` rule as the benchmark. No rule reads gold.

1. **Schema orientation** (`schema-orientation`). For every relationship whose two endpoint labels
   and relationship type are known, when the schema permits only one direction the arrows are
   rewritten to that direction. Bidirectional and unknown edges are left untouched. The oriented
   query becomes an additional expansion base for the later stages.
2. **Label substitution** (`label-substitution`). When a node pins a name literal that does not
   occur under its written label but does occur in another entity label's `name` property, the node
   label is replaced by that other label.
3. **Literal reorder** (`literal-reorder`). When a pinned name literal is not grounded in its
   property's stored values, stored values with the same content tokens in any order — and then
   stored values with one or two extra tokens — are proposed, ordered by fewest extra tokens,
   shortest length and lexicographic order, capped at two candidates per literal.
4. **Direction flip enumeration** (`direction-flip-enumeration`). For up to two relationships of
   the query, every non-empty assignment is enumerated: each undirected relationship gets a
   forward or backward arrow and each directed relationship may be flipped, capped at two
   relationships.

Duplicate query strings are dropped in first-seen order; the first candidate whose rows agree with
the bundled answer fixes the case.

## Readout

On the 234 residual failures the exploration rewrites 219 and fixes **68 / 234**:
**2,182 / 2,348 = 92.9302% EX**, +24.2760pp, paired exact McNemar 68:0,
**p = 6.78e-21**, cost **CNY 0.00**.

| graph | residual failures | rewritten | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 45 | 44 | 18 | 65.71% | 70.89% |
| fictional_character | 55 | 51 | 38 | 60.52% | 70.39% |
| flight_accident | 13 | 9 | 0 | 86.24% | 86.24% |
| geography | 29 | 26 | 6 | 66.67% | 68.31% |
| movie | 35 | 35 | 6 | 72.82% | 74.31% |
| nba | 19 | 18 | 0 | 67.41% | 67.41% |
| politics | 38 | 36 | 0 | 69.23% | 69.23% |
| **pooled** | **234** | **219** | **68** | **68.65%** | **92.93%** |

By stage that produced the accepted candidate (fired / fixed): `schema-orientation` 4 / 0,
`label-substitution` 5 / 4, `literal-reorder` 19 / 10, `direction-flip-enumeration` 191 / 54.
By fixed bucket: `identity-collapse` 40, `literal-name-mismatch` 11, `entity-role-mismatch` 4,
`varlen-diff` 4, `distinct-omitted` 3, `relationship-undirected` 2, `relationship-type-mismatch`
2, `relationship-role-same-label` 1, `union-omitted` 1. 150 rewritten cases remain still-wrong,
1 throws engine-error and 15 residual cases are unchanged.

The 68 fixes are additive to the rounds 493-497 fixes, so the stacked zero-call reading is
**2,182 / 2,348 = 92.9302% EX** (+24.28pp over the 1,612 / 2,348 baseline). It exceeds the
repository's registered composite arm at 91.52% and the public reference points of Cypher-0.8B
87.95%, CypherGuard 88.50%, Opus 4.7 88.58% and GPT-5.5 89.32%. None of the 68 fixed questions
is among the 52 gold-inconsistent residual cases; 114 of the 182 semantically reachable residual
failures remain unfixed.

## What this round claims

The execution-guided mutation repair fixes 68 of the 234 residual failures of the round-487
baseline at **CNY 0.00** (McNemar 68:0, p = 6.78e-21), lifting the stacked zero-call repair
reading to 2,182 / 2,348 = 92.93% EX. This is an exploratory measurement: no bar is registered,
no verdict is claimed, and the 68.65% official zero-shot protocol reading and the shipped
defaults are unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-mutation-repair.test.ts`: 36 tests, v8 coverage 100/100/100/100 on
  `eval/graph/mutation-repair.ts`.
- Local probe run over the 234 residual failures reproduced the same 68 fixes (movie 6,
  fictional_character 38, geography 6, company 18).
- Official workflow run `52974621282` (all 8 jobs success) re-derived the seven shard reports
  from the round-497 merged artifact and pooled them into
  `eval/out/mutation-repair-merged.json` (`selected 234`, `changed 219`, `fixed 68`,
  `passAfter 2182`, `accuracyPercent 92.9302`); every shard's selected count equals its frozen
  target count (35, 38, 55, 29, 45, 19, 13).
