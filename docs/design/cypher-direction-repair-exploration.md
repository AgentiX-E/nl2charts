# Exploration: zero-call relationship-direction repair on the round-487 direction failures (round 492)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**, 690 wrong and
46 engine-error. Round 488 bucketed the 690 wrong answers without a model call: **80 of them
(11.59%) have a primary bucket that names a relationship-direction defect** —
`relationship-undirected` (58), `relationship-role-same-label` (10), `relationship-reversed` (7) and
`relationship-endpoint-mismatch` (5).

Round 492 asks an exploratory question: **can those 80 direction failures be repaired without a
model call, by rewriting only the arrow of a relationship pattern?**

This round is exploratory: it freezes the rule family and measures the readout, but registers no
bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/direction-repair.ts`) and the workflow (`.github/workflows/graph-direction-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target buckets | `relationship-undirected`, `relationship-role-same-label`, `relationship-reversed`, `relationship-endpoint-mismatch` (round-488 classifier) |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 80 wrong questions (movie 3, politics 41, fictional_character 24, geography 1, company 11, nba 0, flight_accident 0) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/direction-repair.ts` (`pnpm bench:graph:direction-repair`) |
| workflow | `.github/workflows/graph-direction-repair.yml` |
| untouched | the 1,612 baseline passes, the other 610 wrong questions, and all 46 engine-errors |

## Rules

Every target query is parsed into node patterns and relationship patterns; each relationship is
paired with the node patterns on its two sides, and labels are resolved through variables bound in
any pattern of the same query. The final `RETURN` projects a set of node variables, traced through
`WITH`/`UNWIND` aliases; the distance of each node variable to that projected set is a BFS over the
query's own edges.

| rule | shape matched | rewrite |
| --- | --- | --- |
| `orient-undirected-toward-projection` | undirected `-[:T]-` with a single relationship type | direct the edge toward the endpoint nearer to the projected variables (`da < db` → right-to-left, `da > db` → left-to-right); ties or unknown distances fall back to right-to-left |
| `flip-missing-store-direction` | directed edge between two labelled nodes | when the store has no edge in the written direction but does have the reverse direction, flip to the stored direction (one read-only `EXISTS` probe per label/type/label triple, cached) |
| `orient-same-label-toward-projection` | directed edge whose two endpoints carry the same label | when the projection distances tie or are unknown (the same-label triple cannot be ordered by the store), take the default right-to-left direction; a strictly ordered pair keeps its written direction |

Edges without a single relationship type, bidirectional `<-[:T]->` patterns, and edges missing an
endpoint label are left unchanged. Only the arrow text between the two nodes is replaced; every
other byte of the query is preserved. No gold query, gold literal or reference answer enters any
rule.

## Scoring and invariants

Every rewritten statement is executed once on the same store and scored with the same `rowsAgree`
rule and the same `orderMatters` rule (the gold query has an `ORDER BY`) as the benchmark. A
rewritten statement that agrees is `fixed`; one that executes and disagrees is `still-wrong`; one
that throws is `engine-error`; a query no rule matches stays `unchanged` and is never executed.
Passing questions are never selected, so the paired comparison with the baseline has zero losses by
construction.

The per-graph target counts are frozen in `TARGET_BY_GRAPH` and checked by both
`selectDirectionTargets` and `mergeDirectionReports`; a wrong number refuses before any query runs.
The store probes are read-only `RETURN EXISTS { MATCH ... } AS ok` statements; nothing is written.

## Observed exploration readout

Measured on the round-487 official-protocol baseline (run `52907874133`, 1,612 / 2,348 = 68.6542%
EX): **41 of the 80 fixed**, 75 rewritten, 5 unchanged, 34 still wrong, 0 engine-error. Pooled
**1,653 / 2,348 = 70.4003% EX**, +1.75pp, paired exact McNemar 41:0, p = 9.09e-13. Cost **CNY 0.00**.

| graph | direction failures | rewritten | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 11 | 11 | 8 | 65.71% | 68.01% |
| fictional_character | 24 | 22 | 18 | 60.52% | 65.19% |
| flight_accident | 0 | 0 | 0 | 86.24% | 86.24% |
| geography | 1 | 1 | 1 | 66.67% | 66.94% |
| movie | 3 | 3 | 1 | 72.82% | 73.07% |
| nba | 0 | 0 | 0 | 67.41% | 67.41% |
| politics | 41 | 38 | 13 | 69.23% | 72.56% |
| **pooled** | **80** | **75** | **41** | **68.65%** | **70.40%** |

By rule (cases where the rule fired / fixed among them): `flip-missing-store-direction` 9 / 9,
`orient-same-label-toward-projection` 9 / 10, `orient-undirected-toward-projection` 24 / 58.
By primary bucket: `relationship-undirected` 24 / 58, `relationship-role-same-label` 9 / 10,
`relationship-reversed` 7 / 7 and `relationship-endpoint-mismatch` 1 / 5.

The 39 remaining failures are 34 `still-wrong` rewrites (25 of them politics `relationship-undirected`
pairs, where both stored directions exist so neither the projection heuristic nor the store can
orient them) and 5 `unchanged` queries (no decidable typed edge, or an ordered same-label edge
left as written). Stacked with the round-489 literal repair (79 fixed) and the round-490/491
identity restoration (86 fixed), whose primary buckets are disjoint from the four direction buckets,
the three zero-call stages would read **1,818 / 2,348 = 77.43% EX** (+8.77pp).

## What the outcome can and cannot claim

It can claim that the direction rules, applied only to the frozen 80-question direction bucket and
scored on the same store with the same rule, repair 41 questions with zero losses and zero model
calls. It cannot claim a pre-registered verdict (no bar was registered this round), a change to the
official zero-shot protocol reading of 68.65%, or a causal share of the gap to the 91.52% combined
arm. The remaining 34 failures are headroom for other mechanisms, not a failure of the direction
mechanism on the queries it can parse.

## Verification before dispatch (zero model calls)

- `test/graph-direction-repair.test.ts`: 44 tests covering clause splitting, top-level item
  splitting, node/relationship/edge parsing through quotes, escapes and bracket depths, projection
  alias tracing and its guards, the cached read-only store probe, all three rewrite rules and their
  fallbacks, every case reason and error path, the target selection and its refusals, the report
  parser and its refusals, the pooled accuracy/delta/McNemar computation, CLI parsing, store
  injection/close and the console logger;
- `eval/graph/direction-repair.ts` has 100% statements/branches/functions/lines on the eval coverage
  configuration and its ledger row;
- no model call is made by tests or by the pre-dispatch checks.
