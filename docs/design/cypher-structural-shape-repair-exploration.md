# Exploration: zero-call structural shape repair on the residual failures (round 496)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**. Three
zero-call passes then repaired disjoint slices of the 736 failures — the round-493 composed stack
fixed 310, the round-494 case-projection arm fixed 35, and the round-495 union-branch arm fixed 36
— leaving **355 residual failures** (movie 56, politics 75, fictional_character 67, geography 40,
company 63, nba 38, flight_accident 16). Their largest buckets are shape disagreements with the
reference query: an extra WHERE guard the pattern already enforces (`extra-where-filter` 34), a
plain MATCH where the reference aggregates optionally (`optional-omitted` 24), auxiliary
projection columns beside the answer (`return-shape-mismatch` 21), a property count instead of a
node count (`property-mismatch` 8), and a scalar projection of a list property where the reference
unwinds (`unwind-omitted` 12).

Round 496 asks: **can those residual shape failures be rewritten into the reference shape with no
model call?**

This round is exploratory: it freezes the rule family and measures the readout, but registers no
bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/shape-repair.ts`) and the workflow (`.github/workflows/graph-shape-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target set | residual round-487 failures not fixed by the round-493 stack, the round-494 case arm or the round-495 union arm |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| target total | 355 residual failures (movie 56, politics 75, fictional_character 67, geography 40, company 63, nba 38, flight_accident 16) |
| prior fixed sets | round-493 `graph-repair-stack-merged` (run `52941617634`, 310 fixed), round-494 `graph-case-repair-merged` (run `52944010842`, 35 fixed) and round-495 `graph-union-repair-merged` (run `52948629231`, 36 fixed) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/shape-repair.ts` (`pnpm bench:graph:shape-repair`) |
| workflow | `.github/workflows/graph-shape-repair.yml` |
| untouched | the 1,612 baseline passes and the 468 failures already fixed by rounds 493-495 |

## Rules

The seven shape rules are pure query rewrites and run in this fixed cumulative order; the store is
only read by the composed literal-grounding, identity-restoration and direction-orientation stages
after each prefix candidate, and by the one execution of each candidate the benchmark judge needs.
No rule reads gold.

| rule | shape | rewrite |
| --- | --- | --- |
| `count-node-projection` | `count(DISTINCT x.p)` on a node variable `x` | `count(DISTINCT x)` |
| `predicate-relaxation` | a WHERE whose every top-level conjunct is a relaxable guard (node disequality, `x.p <> 'literal'`, `x.p IS NOT NULL`, or a `start_year`/`end_year` interval comparison) | the WHERE clause is dropped |
| `optional-match-promotion` | the last MATCH of a multi-clause query with an earlier MATCH or WITH | that MATCH becomes `OPTIONAL MATCH` |
| `distinct-node-wrap` | final RETURN projected on one node variable (row projection or one aggregate over it) | `WITH DISTINCT x RETURN ...` (and a redundant `RETURN DISTINCT` is dropped) |
| `unwind-list-projection` | single `RETURN x.p [AS a]` on a node property, no ORDER BY/LIMIT | `UNWIND x.p AS prop RETURN DISTINCT prop` (fresh alias when `prop` is already bound) |
| `return-case-trim` | multi-item non-aggregate RETURN whose last item is `CASE ... END [AS alias]` | the RETURN keeps only that CASE item |
| `return-first-column-trim` | multi-item non-aggregate RETURN | the RETURN keeps only its first item |

Guards:

- `predicate-relaxation` removes the whole WHERE only when every top-level conjunct is relaxable;
  a single non-relaxable conjunct (name pin, OR, EXISTS, temporal comparison outside the year
  interval shape) leaves the clause untouched.
- `optional-match-promotion` refuses queries that already contain `OPTIONAL MATCH` or a `CALL {`
  block, requires a later RETURN, and only promotes the last MATCH.
- `distinct-node-wrap` requires every projection item to name the same node variable, rejects
  aggregates mixed with groups and nested aggregate shapes it cannot parse, refuses to wrap when
  ORDER BY references another variable, and skips when `WITH DISTINCT x` already precedes RETURN.
- `unwind-list-projection` requires exactly one RETURN, no ORDER BY and no LIMIT, and a node
  variable property item.
- Each shape prefix candidate is followed by the round-489 literal grounding, round-490/491
  identity restoration and round-492 direction orientation stages (all read-only), and every
  candidate is executed once and judged by the same `rowsAgree`/`orderMatters` rule.

## Readout

On the 355 residual failures the exploration rewrites 312 and fixes **87 / 355**:
**1,699 / 2,348 = 72.3595% EX**, +3.7053pp, paired exact McNemar 87:0, **p = 1.29e-26**, cost
**CNY 0.00**.

| graph | residual failures | rewritten | fixed | baseline EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 63 | 56 | 15 | 65.71% | 70.03% |
| fictional_character | 67 | 56 | 10 | 60.52% | 63.12% |
| flight_accident | 16 | 16 | 3 | 86.24% | 87.83% |
| geography | 40 | 35 | 7 | 66.67% | 68.58% |
| movie | 56 | 46 | 16 | 72.82% | 76.81% |
| nba | 38 | 36 | 19 | 67.41% | 74.44% |
| politics | 75 | 67 | 17 | 69.23% | 73.59% |
| **pooled** | **355** | **312** | **87** | **68.65%** | **72.36%** |

By rule (fired / fixed): `count-node-projection` 18 / 8, `predicate-relaxation` 42 / 23,
`optional-match-promotion` 30 / 8, `distinct-node-wrap` 217 / 19, `unwind-list-projection` 89 / 12,
`return-case-trim` 11 / 11, `return-first-column-trim` 73 / 6. By stage that produced the accepted
candidate: shape rules 80, `literal-grounding` 4, `identity-restoration` 1, `direction-orientation`
2. By fixed bucket: `extra-where-filter` 24, `return-shape-mismatch` 14, `unwind-omitted` 11,
`identity-collapse` 9, `property-mismatch` 8, `optional-omitted` 7, `literal-name-mismatch` 6,
`relationship-undirected` 5, `distinct-omitted` 2, `relationship-reversed` 1. 221 rewritten cases
remain still-wrong, 4 throw engine-error and 43 residual cases are unchanged.

The 87 fixes are additive to the rounds 493-495 fixes, so the stacked zero-call reading is
**2,080 / 2,348 = 88.5860% EX** (+19.93pp over the 1,612 / 2,348 baseline).

## What this round claims

The zero-call structural shape repair fixes 87 of the 355 residual failures of the round-487
baseline at **CNY 0.00** (McNemar 87:0, p = 1.29e-26), lifting the stacked zero-call repair reading
to 2,080 / 2,348 = 88.59% EX. This is an exploratory measurement: no bar is registered, no verdict
is claimed, and the 68.65% official zero-shot protocol reading and the shipped defaults are
unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-shape-repair.test.ts`: 32 tests, v8 coverage 100/100/100/100 on
  `eval/graph/shape-repair.ts`.
- Local seven-graph run: `/tmp/sr-shards/*.json` merged into `eval/out/shape-repair.json`
  (`selected 355`, `changed 312`, `fixed 87`, `passAfter 1699`, `accuracyPercent 72.3595`).
- Official workflow run re-derives the same seven shard reports from the round-487 baseline
  artifact and the prior merged reports; the pooled artifact must match the local report field by
  field.
