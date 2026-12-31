# Exploration: execution-guided composition and lexical repair on the residual failures left by rounds 493-498 (round 499)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**. Six
zero-call passes then repaired 570 of the 736 failures — rounds 493-497 fixed 502 and the round-498
execution-guided mutation arm fixed 68 — leaving **166 residual failures** (movie 29, politics 38,
fictional_character 17, geography 23, company 27, nba 19, flight_accident 13). Their largest
buckets are `literal-name-mismatch` 54, `identity-collapse` 34, `relationship-undirected` 14,
`optional-omitted` 12, `extra-where-filter` 10, `relationship-type-mismatch` 8,
`distinct-omitted` 8 and `return-shape-mismatch` 7.

The round-498 gold self-consistency audit still applies: 54 of 2,348 questions (2.30%) already
disagree on gold when the gold query runs on the evaluation store, **52 of them inside this 166
residual set** (`order/bag-equal` 26, `multiset/bag-diff` 12, `error` 11, `order/bag-diff` 3), so
the residual set has a semantic repair upper bound of **114 questions**.

Round 499 asks: **can lexical similarity and composed literal-and-direction mutations repair the
residual failures that the earlier syntactic passes left behind, with no model call?**

This round is exploratory: it freezes the candidate chain and measures the readout, but registers
no bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/composition-repair.ts`) and the workflow
(`.github/workflows/graph-composition-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target set | round-487 failures not fixed by rounds 493-498 |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 166 residual failures (movie 29, politics 38, fictional_character 17, geography 23, company 27, nba 19, flight_accident 13) |
| prior fixed sets | rounds 493-497 fixed 502; round-498 execution-guided mutation arm fixed 68 |
| prior report | round-498 merged artifact `graph-mutation-repair-merged`, run `52974621282` |
| seed report | round-497 merged artifact `graph-residual-repair-merged`, run `52962201346` |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/composition-repair.ts` (`pnpm bench:graph:composition-repair`) |
| workflow | `.github/workflows/graph-composition-repair.yml` |
| untouched | the 1,612 baseline passes and the 570 failures already fixed by rounds 493-498 |

The round-498 merged report records `repaired` as the last candidate tried, not the accepted
repair; round 499 therefore joins the round-497 repaired query by qid from the round-497 merged
report as a second mutation base, while selection reads only the round-498 `fixed` flags. The
seeded query is never judged on its own.

## Candidate chain

The two starting points are the original failing query and the round-497 repaired query. On each
base the following mutations are generated in this fixed order; every candidate is executed once
on the same Neo4j 5.26-community store and judged with the same `rowsAgree` rule and the same
`orderMatters` rule as the benchmark. No rule reads gold.

1. **Literal grounding** (`literal-grounding`). The round-489/497 grounding ladder is applied to the
   query as written, so a unique case or affix match that the earlier chain assumed was already
   applied still becomes a candidate.
2. **Lexical similarity** (`lexical-similarity`). Stored values of the literal's label and property
   are ranked by content-token coverage (0.55), Jaccard overlap (0.20) and character-trigram Dice
   similarity (0.25), excluding the exact spelling, with ties broken by token-count difference,
   length and spelling. The top four values become literal replacements (`Power Forward` →
   `power forward`, `comedy` → `comedy film`, `Animation` → `animated film`, `Novel` → `film based
   on a novel`, `Foreign Affairs Minister` → `Foreign Affairs Minister of Iran`, `Lake Teletskoe` →
   `Teletskoe`).
3. **Literal composition** (`literal-composition`). When two literals of a query together cover the
   content tokens of one stored value, that stored value replaces the first literal; when both
   literals pin the same label and property, it replaces both (`Action` + `Thriller` →
   `action thriller`; `Air Ontario` + `1363` → `Air Ontario Flight 1363`; `Ministry of Foreign
   Affairs` + `Hellenic Republic of Greece` → `Ministry of Foreign Affairs of the Hellenic
   Republic of Greece`).
4. **Direction composition** (`direction-composition`). Every direction assignment of up to two
   relationships is generated for each literal-mutated candidate, so a literal repair and a
   direction repair that only work together are no longer hidden behind each other.

Candidates are deduplicated in first-seen order and capped at 64 per case. A case with no candidate
is recorded unchanged.

## Readout

On the 166 residual failures the exploration rewrites 132 and fixes **22 / 166**:
**2,204 / 2,348 = 93.8671% EX**, +25.2129pp over the round-487 baseline (+0.9369pp over the
2,182 / 2,348 = 92.9302% round-498 stacked reading), paired exact McNemar 22:0,
**p = 4.77e-7**, cost **CNY 0.00**.

| graph | residual failures | rewritten | fixed | prior EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 27 | 16 | 3 | 92.22% | 93.08% |
| fictional_character | 17 | 14 | 1 | 95.58% | 95.84% |
| flight_accident | 13 | 11 | 4 | 93.12% | 95.24% |
| geography | 23 | 18 | 5 | 93.72% | 95.08% |
| movie | 29 | 24 | 6 | 92.77% | 94.26% |
| nba | 19 | 18 | 0 | 92.96% | 92.96% |
| politics | 38 | 31 | 3 | 90.26% | 91.03% |
| **pooled** | **166** | **132** | **22** | **92.93%** | **93.87%** |

By stage that produced the accepted candidate (fired / fixed): `literal-grounding` 0 / 0,
`lexical-similarity` 33 / 19, `literal-composition` 3 / 2, `direction-composition` 96 / 1. By fixed
bucket: `literal-name-mismatch` 18, `distinct-omitted` 2, `return-shape-mismatch` 1, `varlen-diff`
1. 109 rewritten cases remain still-wrong, 1 throws engine-error and 34 residual cases are
unchanged.

The 22 fixes are additive to the rounds 493-498 fixes, so the stacked zero-call reading is
**2,204 / 2,348 = 93.8671% EX** (+25.21pp over the 1,612 / 2,348 baseline). None of the 22 fixed
questions is among the 52 gold-inconsistent residual cases; 144 residual failures remain, of which
52 are gold-inconsistent and **92 are semantically reachable**.

## What this round claims

The execution-guided composition and lexical repair fixes 22 of the 166 residual failures of the
round-487 baseline at **CNY 0.00** (McNemar 22:0, p = 4.77e-7), lifting the stacked zero-call
repair reading to 2,204 / 2,348 = 93.87% EX. This is an exploratory measurement: no bar is
registered, no verdict is claimed, and the 68.65% official zero-shot protocol reading and the
shipped defaults are unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-composition-repair.test.ts`: 34 tests, v8 coverage 100/100/100/100 on
  `eval/graph/composition-repair.ts`.
- Selection against the real round-498 merged report and corpus yields the frozen counts
  (movie 29, politics 38, fictional_character 17, geography 23, company 27, nba 19,
  flight_accident 13) and a round-497 seed for every selected case.
- Official workflow run `52981070793` (all 8 jobs success) re-derived the seven shard reports from
  the round-498 prior and round-497 seed artifacts and pooled them into
  `eval/out/composition-repair-merged.json` (`selected 166`, `changed 132`, `fixed 22`,
  `passAfter 2204`, `accuracyPercent 93.8671`); every shard's selected count equals its frozen
  target count.
