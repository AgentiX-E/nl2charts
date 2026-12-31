# Exploration: zero-call case-projection repair on the `case-omitted` failures (round 494)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**. Round 488
bucketed the 690 wrong answers without a model call; **35 of them** have the primary bucket
`case-omitted` — gold picks the better of two named entities with a `CASE` expression, while the
prediction selects a single row with `IN [...] ORDER BY ... DESC LIMIT 1` (34) or filters with a
binary comparison and returns the left name (1). The round-493 composed pass fixed none of them,
because both shapes are outside its rule set.

Round 494 asks: **can those 35 failures be rewritten into the two-entity `CASE` projection with no
model call?**

This round is exploratory: it freezes the rule family and measures the readout, but registers no
bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/case-repair.ts`) and the workflow (`.github/workflows/graph-case-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target bucket | `case-omitted` (round-488 classifier) |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 35 wrong questions (movie 6, politics 4, fictional_character 1, geography 15, company 4, nba 3, flight_accident 2) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/case-repair.ts` (`pnpm bench:graph:case-repair`) |
| workflow | `.github/workflows/graph-case-repair.yml` |
| untouched | the 1,612 baseline passes, the other 655 wrong questions and the 46 engine-errors |

## Rules

Both rules are pure query rewrites; the store is only read by the one execution of the rewritten
statement that the benchmark judge needs, and no rule reads gold.

| rule | shape | rewrite |
| --- | --- | --- |
| `case-from-in-list-selector` | `MATCH (x:L) WHERE x.name IN [a, b] [AND x.p2 IS NOT NULL] RETURN x.name, x.p ORDER BY x.p DESC LIMIT 1` | `MATCH (a:L {name: a}), (b:L {name: b}) RETURN CASE WHEN a.p > b.p THEN a.name ELSE b.name END AS answer` |
| `case-from-binary-comparison` | `MATCH (a:L {name: a}), (b:L {name: b}) WHERE a.p > b.p RETURN a.name` | the same two-entity `CASE` projection |

Guards:

- The IN list is split with the shared top-level comma splitter so commas inside quoted names stay
  inside the literal; both items must be single- or double-quoted string literals (escapes kept)
  and the list must hold exactly two of them.
- The optional `IS NOT NULL` guard must name the ordering property itself; any other guard leaves
  the query untouched.
- Keywords are matched case-sensitively as written by the baseline protocol (`MATCH`, `WHERE`,
  `IN`, `RETURN`, `ORDER BY`, `DESC`, `LIMIT 1`); a lower-case selector is left untouched.
- The binary-comparison rule requires both nodes to carry the same label, the same property on
  both sides and `RETURN` of the left node's name.

## Readout

On the round-487 baseline the exploration rewrites all 35 targets and fixes **35 / 35**:
**1,647 / 2,348 = 70.1448% EX**, +1.4906pp, paired exact McNemar 35:0, **p = 5.82e-11**, cost
**CNY 0.00**.

| graph | case failures | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: |
| company | 4 | 4 | 65.71% | 66.86% |
| fictional_character | 1 | 1 | 60.52% | 60.78% |
| flight_accident | 2 | 2 | 86.24% | 87.30% |
| geography | 15 | 15 | 66.67% | 70.77% |
| movie | 6 | 6 | 72.82% | 74.31% |
| nba | 3 | 3 | 67.41% | 68.52% |
| politics | 4 | 4 | 69.23% | 70.26% |
| **pooled** | **35** | **35** | **68.65%** | **70.14%** |

By rule: `case-from-in-list-selector` 34 fixed of 34 fired, `case-from-binary-comparison` 1 fixed
of 1 fired; 0 still-wrong, 0 engine-error, 0 unchanged. The 35 targets are disjoint from the
round-493 stage targets that already fixed (the composed pass left all 35 unchanged), so a fifth
stage in the composed pass would read **1,957 / 2,348 = 83.35% EX**.

## What this round claims

The zero-call case-projection repair fixes all 35 `case-omitted` failures of the round-487
baseline at **CNY 0.00** (McNemar 35:0, p = 5.82e-11). This is an exploratory measurement: no bar is
registered, no verdict is claimed, and the 68.65% official zero-shot protocol reading and the
shipped defaults are unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-case-repair.test.ts`: 26 tests, v8 coverage 100/100/100/100 on `eval/graph/case-repair.ts`.
- Official workflow `graph-case-repair` run over the seven-graph matrix; its merged artifact is
  archived under `readings/494/` in the docs repository and must match the local seven-graph
  reading field for field.
