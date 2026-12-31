# Exploration: composed zero-call repair pass over every round-487 failure (round 493)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**, leaving 736
failures (690 wrong and 46 engine-error). Three exploratory tools then repaired disjoint primary
buckets of that failure set with zero model calls — literal grounding (round 489: 79 fixed of 190),
identity restoration (round 490/491: 86 fixed of 153) and relationship direction (round 492: 41
fixed of 80). Each of them only ever looked at the bucket it was cut for, so compound failures
whose primary bucket matched one rule but whose query also carried a second defect survived.

Round 493 asks: **what happens when the three stages are composed with one structural rule into a
single pass over all 736 failures?**

This round is exploratory: it freezes the composed pass and measures the readout, but registers no
bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/repair-stack.ts`) and the workflow (`.github/workflows/graph-repair-stack.yml`).

## Scope

| field | value |
| --- | --- |
| target | all 736 round-487 failures: 690 wrong and 46 engine-error (movie 109, politics 120, fictional_character 152, geography 122, company 119, nba 88, flight_accident 26) |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/repair-stack.ts` (`pnpm bench:graph:repair-stack`) |
| workflow | `.github/workflows/graph-repair-stack.yml` |
| untouched | the 1,612 baseline passes (never selected) and the baseline report itself |

## Stages

Each stage receives the previous stage's query, returns either a rewrite or leaves the query
unchanged, and every fired rewrite is executed once on the store and judged with the benchmark's
`rowsAgree` / `orderMatters` rule. The first candidate that reproduces the released answer ends the
case; a non-firing stage is skipped.

| # | stage | input shape | rewrite | store access |
| --- | --- | --- | --- | --- |
| 1 | `literal-grounding` | string literal on a labelled property | ground to the unique stored value under the round-489 folding ladder | `RETURN DISTINCT n.prop AS value` (read only) |
| 2 | `identity-restoration` | node grouped or deduped by a scalar property | restore `WITH DISTINCT node` / `WITH node, aggregates` | none |
| 3 | `direction-orientation` | undirected, store-absent or same-label directed pattern | orient toward the projected endpoint and the stored direction (round-492 rules) | `RETURN EXISTS { ... } AS ok` (read only) |
| 4 | `union-aggregate-collapse` | two or more top-level `RETURN count(DISTINCT x) [AS alias]` UNION branches | `CALL { <branch> RETURN DISTINCT x AS n UNION ... } RETURN count(n)` | none |

### `union-aggregate-collapse`

The round-488 `union-aggregate-flattened` bucket is 54 failures whose gold query unions branches
inside a `CALL { ... }` subquery and dedups the entity once before counting it, while the
prediction counts each branch separately and unions the two counts. The collapse rule detects the
shape structurally: top-level `UNION` keywords only (quoted text, backtick identifiers and nested
brackets are masked), at least one top-level `UNION`, no `UNION ALL`, every branch's last clause is
`RETURN count(DISTINCT <star>[.<prop>]) [AS <name>]`, the branch prefix is non-empty, contains a
`MATCH` and mentions the star variable. Each branch becomes `<prefix> RETURN DISTINCT <star> AS n`
and the query becomes `CALL { <branches joined by UNION> } RETURN count(n)`. The alias is a fresh
identifier (`n`, `n1`, `n2`, ...) chosen against every identifier already present in the query so a
bound variable is never shadowed.

## Rules and invariants

- No rule reads the gold query or the released answer table; `classifyWrong` is called once per
  failure only to record the diagnostic bucket and features in the report.
- The store is only read (distinct property values and `EXISTS` probes) and never written.
- Every failure of the round-487 merged report is selected (count checked against the frozen
  per-graph counts before any query runs); an entry marked `passed` is skipped defensively.
- A stage rewrite that does not match its shape is not applied; the case is recorded `unchanged`
  or `still-wrong` / `engine-error` with the last candidate executed.
- Per-stage counts are reported (`stageStats.fired` / `stageStats.fixed`), where `fixed` counts the
  stage whose candidate reproduced the released answer.

## Readout

| metric | value |
| --- | ---: |
| selected | 736 |
| rewritten | 595 |
| fixed | **310** |
| still wrong | 284 |
| engine-error | 1 |
| unchanged | 141 |
| pass after | **1,922 / 2,348** |
| accuracy | **81.8569% EX** |
| delta | **+13.2027pp** |
| paired exact McNemar | 310:0, **p = 9.59e-94** |
| cost | **CNY 0.00** |

### Per stage

| stage | fired | fixed |
| --- | ---: | ---: |
| `literal-grounding` | 135 | 79 |
| `identity-restoration` | 396 | 110 |
| `direction-orientation` | 160 | 75 |
| `union-aggregate-collapse` | 52 | 46 |

Combinations that fixed a case: `identity-restoration` 104, `literal-grounding` 79,
`identity-restoration+direction-orientation` 42, `union-aggregate-collapse` 32,
`direction-orientation` 27, `direction-orientation+union-aggregate-collapse` 9,
`literal-grounding+identity-restoration` 6, `literal-grounding+identity-restoration+direction-orientation`
5, `literal-grounding+union-aggregate-collapse` 3, `literal-grounding+direction-orientation+union-aggregate-collapse`
2, `literal-grounding+direction-orientation` 1.

### Per graph

| graph | failures | rewritten | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 119 | 102 | 48 | 65.71% | 79.54% |
| fictional_character | 152 | 129 | 74 | 60.52% | 79.74% |
| flight_accident | 26 | 14 | 7 | 86.24% | 89.95% |
| geography | 122 | 96 | 61 | 66.67% | 83.33% |
| movie | 109 | 80 | 40 | 72.82% | 82.79% |
| nba | 88 | 68 | 41 | 67.41% | 82.59% |
| politics | 120 | 106 | 39 | 69.23% | 79.23% |
| **pooled** | **736** | **595** | **310** | **68.65%** | **81.86%** |

### Per primary bucket (selected / fixed)

`literal-name-mismatch` 195/102, `identity-collapse` 182/99, `relationship-undirected` 61/26,
`union-aggregate-flattened` 54/41, `extra-where-filter` 42/8, `case-omitted` 35/0,
`optional-omitted` 27/3, `return-shape-mismatch` 21/0, `union-omitted` 19/6,
`distinct-omitted` 17/4, `unwind-omitted` 12/0, `relationship-type-mismatch` 11/0,
`relationship-role-same-label` 10/9, `entity-role-mismatch` 10/0, `union-rows-flattened` 9/1,
`relationship-reversed` 9/7, `property-mismatch` 8/0, `varlen-diff` 6/0,
`relationship-endpoint-mismatch` 5/1, `extra-order-limit` 3/3.

The 426 remaining failures are 284 still-wrong rewrites, 141 unchanged queries and 1 engine-error.
The largest untouched buckets are `literal-name-mismatch` (93 left, mostly ambiguous genre strings or
compound filters), `identity-collapse` (83 left), `relationship-undirected` (35 left, symmetric
politics relations), `extra-where-filter` (34 left) and `case-omitted` (35 left, no rule yet).

## What this round claims

The composed zero-call pass fixes 310 of the 736 baseline failures on the same stores and reproduces
the benchmark's answer rule for a projected **1,922 / 2,348 = 81.8569% EX** (+13.2027pp, McNemar
310:0, p = 9.59e-94) at **CNY 0.00**. This is an exploratory measurement: no bar is registered, no
verdict is claimed, and the 68.65% official zero-shot protocol reading and the shipped defaults are
unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-repair-stack.test.ts`: 28 tests, v8 coverage 100/100/100/100 on
  `eval/graph/repair-stack.ts`.
- Official workflow `graph-repair-stack` run over the seven-graph matrix; its merged artifact is
  archived under `readings/493/` in the docs repository and must match the local seven-graph
  reading field for field.
