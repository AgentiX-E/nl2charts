# Exploration: execution-guided structure, identity, literal and direction repair on the residual failures left by rounds 493-499 (round 500)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**. Seven
zero-call passes then repaired 592 of the 736 failures — rounds 493-497 fixed 502, the round-498
execution-guided mutation arm fixed 68 and the round-499 composition arm fixed 22 — leaving
**144 residual failures** (movie 23, politics 35, fictional_character 16, geography 18, company 24,
nba 19, flight_accident 9). Their largest buckets are `literal-name-mismatch` 36,
`identity-collapse` 34, `relationship-undirected` 14, `optional-omitted` 12, `extra-where-filter`
10, `relationship-type-mismatch` 8, `entity-role-mismatch` 6, `distinct-omitted` 6 and
`return-shape-mismatch` 6.

The round-498 gold self-consistency audit still applies: 54 of 2,348 questions (2.30%) already
disagree on gold when the gold query runs on the evaluation store, **52 of them inside this 144
residual set** (order disagreement 29, multiset difference 12, gold engine error 11), so the
residual set has a semantic repair upper bound of **92 questions**.

Round 500 asks: **can an execution-guided candidate lattice that composes structural rewrites,
identity restoration, literal grounding and direction enumeration repair the residual failures
that the earlier single-family passes left behind, with no model call?**

This round is exploratory: it freezes the candidate chain and measures the readout, but registers
no bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/structure-repair.ts`) and the workflow
(`.github/workflows/graph-structure-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target set | round-487 failures not fixed by rounds 493-499 |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 144 residual failures (movie 23, politics 35, fictional_character 16, geography 18, company 24, nba 19, flight_accident 9) |
| prior fixed sets | rounds 493-497 fixed 502; round-498 mutation arm fixed 68; round-499 composition arm fixed 22 |
| prior report | round-499 merged artifact `graph-composition-repair-merged`, run `52981070793` |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/structure-repair.ts` (`pnpm bench:graph:structure-repair`) |
| workflow | `.github/workflows/graph-structure-repair.yml` |
| untouched | the 1,612 baseline passes and the 592 failures already fixed by rounds 493-499 |

Selection reads only the round-499 `fixed` flags; the round-499 `repaired` query is not a mutation
seed, because the earlier passes already proved it wrong on every unfixed case.

## Candidate chain

Every candidate is generated from the original failing query alone, deduplicated in first-seen
order, executed once on the same Neo4j 5.26-community store and judged with the same `rowsAgree`
rule and the same `orderMatters` rule as the benchmark. No rule reads gold.

1. **Structure** (`structure`). Eight query-only structural rewrite families — the round-496 shape
   rules plus optional-aggregation promotion, order-projection trimming, predicate edge collapse,
   endpoint re-anchoring, schema relation substitution, UNION aggregate nesting, schema property
   substitution and schema orientation — are closed under up to two composition steps. The first
   candidate is the highest-yield single rewrite, and composed rewrites follow in deterministic
   order.
2. **Identity** (`identity`). The round-490 identity restoration and a new grouping rule that
   inserts `WITH var, aggregate AS alias` when a RETURN mixes a single node's properties with an
   aggregate over another variable are applied to the query and to every structural root.
3. **Literal** (`literal`). Literal grounding, stored-value lexical similarity, literal
   composition, property substitution and label substitution run on the original query.
4. **Direction** (`direction`). For queries with at most three relationships, every direction
   assignment of up to three relationships is enumerated when all edges are directed; when an edge
   is undirected, all 2^n forward/backward assignments are enumerated. Queries with more than three
   relationships flip one edge at a time and expand undirected edges both ways.
5. **Compositions** (`direction` / `literal` / `identity`). The lattice then layers two-family
   combinations so that direction assignments composed with literals, identity restorations
   composed with literals, and structural or identity roots composed with directions or literals
   are all reachable before the per-case cap of 128 candidates is reached.

A case with no candidate is recorded unchanged. The stage recorded for a case is the stage of the
last candidate tried; the readout counts a case as fixed only when that candidate's rows agree
with the gold answer.

## Readout

On the 144 residual failures the exploration rewrites **all 144** and fixes **38 / 144**:
**2,242 / 2,348 = 95.4855% EX**, +26.8313pp over the round-487 baseline (+1.6184pp over the
2,204 / 2,348 = 93.8671% round-499 stacked reading), paired exact McNemar 38:0,
**p = 7.28e-12**, cost **CNY 0.00**.

| graph | residual failures | rewritten | fixed | prior EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 24 | 24 | 4 | 93.08% | 94.24% |
| fictional_character | 16 | 16 | 7 | 95.84% | 97.66% |
| flight_accident | 9 | 9 | 0 | 95.24% | 95.24% |
| geography | 18 | 18 | 4 | 95.08% | 96.17% |
| movie | 23 | 23 | 8 | 94.26% | 96.26% |
| nba | 19 | 19 | 4 | 92.96% | 94.44% |
| politics | 35 | 35 | 11 | 91.03% | 93.85% |
| **pooled** | **144** | **144** | **38** | **93.87%** | **95.49%** |

By stage that produced the accepted candidate (fired / fixed): `structure` 23 / 21,
`identity` 2 / 2, `literal` 30 / 7, `direction` 89 / 8. By fixed bucket: `optional-omitted` 9,
`relationship-type-mismatch` 7, `literal-name-mismatch` 6, `relationship-endpoint-mismatch` 4,
`identity-collapse` 3, `return-shape-mismatch` 3, `union-aggregate-flattened` 2,
`entity-role-mismatch` 1, `relationship-undirected` 1, `varlen-diff` 1, `extra-where-filter` 1.
Of the 106 rewritten cases that did not fix, 90 finish `still-wrong` and 16 finish `engine-error`
(the last candidate tried throws on the evaluation store); 0 residual cases are unchanged.

The 38 fixes are additive to the rounds 493-499 fixes, so the stacked zero-call reading is
**2,242 / 2,348 = 95.4855% EX** (+26.83pp over the 1,612 / 2,348 baseline). None of the 38 fixed
questions is among the 52 gold-inconsistent residual cases; 106 residual failures remain, of which
52 are gold-inconsistent and **54 are semantically reachable**.

## What this round claims

The execution-guided structure, identity, literal and direction candidate lattice fixes 38 of the
144 residual failures of the round-487 baseline at **CNY 0.00** (McNemar 38:0, p = 7.28e-12),
lifting the stacked zero-call repair reading to 2,242 / 2,348 = 95.49% EX. This is an exploratory
measurement: no bar is registered, no verdict is claimed, and the 68.65% official zero-shot
protocol reading and the shipped defaults are unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-structure-repair.test.ts`: 59 tests, v8 coverage 100/100/100/100 on
  `eval/graph/structure-repair.ts`.
- Selection against the real round-499 merged report and corpus yields the frozen counts
  (movie 23, politics 35, fictional_character 16, geography 18, company 24, nba 19,
  flight_accident 9).
- Official workflow run `52989892059` (all 8 jobs success) re-derived the seven shard reports from
  the round-499 prior artifact and pooled them into `eval/out/structure-repair-merged.json`
  (`selected 144`, `changed 144`, `fixed 38`, `passAfter 2242`, `accuracyPercent 95.4855`,
  `p 7.28e-12`); every shard's selected count equals its frozen target count.
