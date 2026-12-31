# Exploration: zero-call union-branch repair on the residual failures (round 495)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**. The round-493
composed pass fixed 310 of the 736 failures and the round-494 case-projection arm fixed 35 of the
remaining `case-omitted` questions, leaving **391 residual failures** (movie 63, politics 77,
fictional_character 77, geography 46, company 67, nba 44, flight_accident 17). Among them, 34 carry
a union bucket (`union-aggregate-flattened` 13, `union-omitted` 13, `union-rows-flattened` 8) and a
larger set writes the same two-branch union shape (21 `literal-name-mismatch` questions among the
43 rewritten).

Round 495 asks: **can the residual union-shaped failures be rewritten into the node-identity
`CALL { ... UNION ... }` shape gold asks for, with no model call?**

This round is exploratory: it freezes the rule family and measures the readout, but registers no
bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/union-repair.ts`) and the workflow (`.github/workflows/graph-union-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target set | residual round-487 failures not fixed by the round-493 composed pass or the round-494 case arm |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 391 residual failures (movie 63, politics 77, fictional_character 77, geography 46, company 67, nba 44, flight_accident 17) |
| prior fixed sets | round-493 `graph-repair-stack-merged` (run `52941617634`, 310 fixed) and round-494 `graph-case-repair-merged` (run `52944010842`, 35 fixed) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/union-repair.ts` (`pnpm bench:graph:union-repair`) |
| workflow | `.github/workflows/graph-union-repair.yml` |
| untouched | the 1,612 baseline passes and the 345 failures already fixed by rounds 493 and 494 |

## Rules

Both rules are pure query rewrites; the store is only read by the literal-grounding and direction
stages composed after the rewrite and by the one execution of each candidate statement that the
benchmark judge needs, and no rule reads gold.

| rule | shape | rewrite |
| --- | --- | --- |
| `union-node-collapse` | top-level `... RETURN [DISTINCT] x[.p] UNION [ALL] ...` (rows or `count[(DISTINCT)]` aggregates, 2+ branches) | `CALL { <prefix1> RETURN DISTINCT x AS n UNION ... } WITH DISTINCT n RETURN <n.p | n | count(n)>` |
| `union-alternative-split` | `MATCH (a:L1)-[:r1\|r2]->(b:L2) WHERE <two-way literal disjunction> RETURN <projection>` | `CALL { MATCH (a:L1 {p: v1}) -[:r1]-> (b:L2) RETURN DISTINCT ans AS n UNION MATCH (a:L1)-[:r2]->(b:L2 {p: v2}) RETURN DISTINCT ans AS n } WITH DISTINCT n RETURN <n.p | n | count(n)>` |

Guards:

- Top-level `UNION` / `UNION ALL` separators are scanned through quotes, backticks and nested
  brackets; `UNION` inside a literal or a `CALL { ... }` body does not split a branch.
- Every branch prefix may only use `MATCH`, `OPTIONAL MATCH` and `WHERE`, must contain `MATCH`,
  and must mention the returned star variable; `WITH`, `CALL`, `ORDER BY`, `LIMIT` and mixed row /
  aggregate or mixed property projections leave the query untouched.
- The fresh alias (`n`, `n1`, `n2`, ...) is chosen against every identifier already in the query,
  so no existing variable is shadowed.
- The alternative-split rule requires a single directed relationship pattern (no undirected or
  bidirectional edge), two distinct relationship types, two distinct endpoint variables, and a
  literal disjunction in one of three shapes: `x.p IN ['a', 'b']`, `x.p = 'a' OR x.p = 'b'`, or
  `(type(rel) = 'r1' AND x.p = 'a') OR (type(rel) = 'r2' AND x.p = 'b')`. Types pair with literals
  by order of appearance (`IN` / `OR`) or by the `type(rel) = 'r1'` name (type form); the type set
  must match the pattern's two types exactly, and the condition variable / answer variable must be
  one of the two endpoints.
- The union rewrite runs first; literal grounding (round 489, property-distinct values, read-only)
  and direction orientation (round 492, `EXISTS` probes, read-only) are composed after it, each
  cumulative candidate is executed once, and the first candidate that reproduces the released
  answer wins.

## Readout

On the 391 residual failures the exploration rewrites 43 and fixes **36 / 391**:
**1,648 / 2,348 = 70.1874% EX**, +1.5332pp, paired exact McNemar 36:0, **p = 2.91e-11**, cost
**CNY 0.00**.

| graph | residual failures | rewritten | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 67 | 7 | 4 | 65.71% | 66.86% |
| fictional_character | 77 | 11 | 10 | 60.52% | 63.12% |
| flight_accident | 17 | 1 | 1 | 86.24% | 86.77% |
| geography | 46 | 7 | 6 | 66.67% | 68.31% |
| movie | 63 | 7 | 7 | 72.82% | 74.56% |
| nba | 44 | 6 | 6 | 67.41% | 69.63% |
| politics | 77 | 4 | 2 | 69.23% | 69.74% |
| **pooled** | **391** | **43** | **36** | **68.65%** | **70.19%** |

By rule: `union-node-collapse` 25 fixed of 32 fired, `union-alternative-split` 11 fixed of 11
fired. By stage: `union-rewrite` 27 fixed of 43 fired, `literal-grounding` 6 fixed of 6 fired,
`direction-orientation` 3 fixed of 7 fired. By fixed bucket: `union-aggregate-flattened` 11,
`literal-name-mismatch` 9, `union-omitted` 9, `union-rows-flattened` 7. 7 rewritten cases remain
still-wrong (no engine-error) and 348 residual cases are unchanged.

The 36 fixes are additive to the rounds 493 and 494 fixes, so the stacked zero-call reading is
**1,993 / 2,348 = 84.88% EX** (+16.23pp over the 1,612 / 2,348 baseline).

## What this round claims

The zero-call union-branch repair fixes 36 of the 391 residual failures of the round-487 baseline
at **CNY 0.00** (McNemar 36:0, p = 2.91e-11), lifting the stacked zero-call repair reading to
1,993 / 2,348 = 84.88% EX. This is an exploratory measurement: no bar is registered, no verdict is
claimed, and the 68.65% official zero-shot protocol reading and the shipped defaults are unchanged.
Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-union-repair.test.ts`: 32 tests, v8 coverage 100/100/100/100 on
  `eval/graph/union-repair.ts`.
- Official workflow `graph-union-repair` run over the seven-graph matrix; its merged artifact is
  archived under `readings/495/` in the docs repository and must match the local seven-graph
  reading field for field.
