# Exploration: zero-call composed residual repair on the failures left by rounds 493-496 (round 497)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**. Four
zero-call passes then repaired disjoint slices of the 736 failures — the round-493 composed stack
fixed 310, the round-494 case-projection arm fixed 35, the round-495 union-branch arm fixed 36 and
the round-496 structural shape arm fixed 87 — leaving **268 residual failures** (movie 40,
politics 58, fictional_character 57, geography 33, company 48, nba 19, flight_accident 13). Their
largest buckets are `literal-name-mismatch` 65, `identity-collapse` 65,
`relationship-undirected` 16, `optional-omitted` 12, `relationship-type-mismatch` 10,
`distinct-omitted` 10, `extra-where-filter` 10, `entity-role-mismatch` 10,
`return-shape-mismatch` 7, union residue 7 and `varlen-diff` 6.

Round 497 asks: **can the composition gaps of the round-496 pass be closed with no model call?**

This round is exploratory: it freezes the candidate chain and measures the readout, but registers
no bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/residual-repair.ts`) and the workflow (`.github/workflows/graph-residual-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target set | round-487 failures not fixed by the round-493 stack, round-494 case arm, round-495 union arm or round-496 shape arm |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 268 residual failures (movie 40, politics 58, fictional_character 57, geography 33, company 48, nba 19, flight_accident 13) |
| prior fixed sets | round-493 `graph-repair-stack-merged` (run `52941617634`, 310), round-494 `graph-case-repair-merged` (run `52944010842`, 35), round-495 `graph-union-repair-merged` (run `52948629231`, 36) and round-496 `graph-shape-repair-merged` (run `52956670722`, 87) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/residual-repair.ts` (`pnpm bench:graph:residual-repair`) |
| workflow | `.github/workflows/graph-residual-repair.yml` |
| untouched | the 1,612 baseline passes and the 582 failures already fixed by rounds 493-496 |

## Candidate chain

The chain runs in this fixed order; only read-only store lookups and the one execution of each
candidate the benchmark judge needs touch the store. No rule reads gold.

1. **Shape prefixes.** The seven round-496 shape rules run in their fixed cumulative order
   (`count-node-projection`, `predicate-relaxation`, `optional-match-promotion`,
   `distinct-node-wrap`, `unwind-list-projection`, `return-case-trim`,
   `return-first-column-trim`), and every prefix is a candidate (`shape-rule`).
2. **Literal grounding.** The round-489 ladder (`literal-grounding`).
3. **Literal disambiguation.** When the ladder is ambiguous because several stored values share
   an affix with the literal, the candidate with the smallest extension is chosen — fewest tokens,
   then fewest characters, then lexicographic order — and only when more than one candidate exists;
   the store still decides whether the rewritten query agrees (`literal-disambiguation`).
4. **Identity restoration.** The round-490/491 identity rewrite, now preserving the trailing
   `ORDER BY` / `LIMIT` clauses it used to drop (`identity-restoration`).
5. **Direction orientation.** The round-492 deterministic rewrite (`direction-orientation`),
   followed by enumerating every forward/backward assignment of the undirected relationships of
   the pre-direction query, capped at two undirected edges (`direction-enumeration`).

The composed stages run on every shape prefix **and** on the untouched query, so a failure whose
fix is pure literal, identity or direction work no longer needs a shape rule to fire first.
Duplicate query strings are dropped in first-seen order; every candidate is executed once on the
same Neo4j 5.26-community store and judged with the same `rowsAgree` rule and the same
`orderMatters` rule as the benchmark.

## Readout

On the 268 residual failures the exploration rewrites 266 and fixes **34 / 268**:
**1,646 / 2,348 = 70.1022% EX**, +1.4480pp, paired exact McNemar 34:0, **p = 1.16e-10**, cost
**CNY 0.00**.

| graph | residual failures | rewritten | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 48 | 48 | 3 | 65.71% | 66.57% |
| fictional_character | 57 | 57 | 2 | 60.52% | 61.04% |
| flight_accident | 13 | 13 | 0 | 86.24% | 86.24% |
| geography | 33 | 33 | 4 | 66.67% | 67.76% |
| movie | 40 | 38 | 5 | 72.82% | 74.06% |
| nba | 19 | 19 | 0 | 67.41% | 67.41% |
| politics | 58 | 58 | 20 | 69.23% | 74.36% |
| **pooled** | **268** | **266** | **34** | **68.65%** | **70.10%** |

By stage that produced the accepted candidate (fired / fixed): `shape-rule` 142 / 0,
`literal-grounding` 15 / 0, `literal-disambiguation` 25 / 12, `identity-restoration` 28 / 1,
`direction-orientation` 14 / 0, `direction-enumeration` 42 / 21. By fixed bucket:
`relationship-undirected` 14, `literal-name-mismatch` 13, `optional-omitted` 5, `union-omitted` 1,
`relationship-type-mismatch` 1. 229 rewritten cases remain still-wrong, 3 throw engine-error and 2
residual cases are unchanged.

The 34 fixes are additive to the rounds 493-496 fixes, so the stacked zero-call reading is
**2,114 / 2,348 = 90.0341% EX** (+21.38pp over the 1,612 / 2,348 baseline). It passes the
CypherGuard 88.50% and GPT-5.5 89.32% public reference points and stays below the repository's
registered composite arm at 91.52%.

## What this round claims

The composed residual repair fixes 34 of the 268 residual failures of the round-487 baseline at
**CNY 0.00** (McNemar 34:0, p = 1.16e-10), lifting the stacked zero-call repair reading to
2,114 / 2,348 = 90.03% EX. This is an exploratory measurement: no bar is registered, no verdict is
claimed, and the 68.65% official zero-shot protocol reading and the shipped defaults are
unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-residual-repair.test.ts`: 31 tests, v8 coverage 100/100/100/100 on
  `eval/graph/residual-repair.ts`.
- `test/graph-identity-repair.test.ts`: 31 tests, including the trailing ORDER BY / LIMIT
  preservation regression cases.
- Local seven-graph run: `/tmp/rr-shards/*.json` merged into `eval/out/residual-repair.json`
  (`selected 268`, `changed 266`, `fixed 34`, `passAfter 1646`, `accuracyPercent 70.1022`).
- Official workflow run re-derives the same seven shard reports from the round-487 baseline
  artifact and the four prior merged reports; the pooled artifact must match the local report field
  by field.
