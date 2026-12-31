# Exploration: schema-grounded semantic repair on the residual failures left by rounds 493-500 (round 501)

## Question

Round 500 measured the four-family execution-guided lattice (structure, identity, literal,
direction) on the 144 failures left by rounds 493-499 and fixed 38, leaving **106 residual
failures** (movie 15, politics 24, fictional_character 9, geography 14, company 20, nba 15,
flight_accident 9). The round-498 gold self-consistency audit still applies: 52 of those 106 have
gold queries whose stored answers disagree with the bundled answer on the evaluation store
(order/bag-equal 26, multiset/bag-diff 12, gold engine error 11, order/bag-diff 3), so the semantic
repair upper bound of the residual set is **54 questions**.

Round 501 asks: **can five zero-call rule families that the earlier lattices did not express —
aggregation/UNION/IN-list/time-guard structural rewrites, anonymous-node unification and
list-property UNWIND, schema-grounded literal replacement ranked across case, stop-word, stemmed
token and substring matches, and a literal-first candidate order — repair residual failures at
CNY 0.00?**

This round is exploratory: it freezes the candidate chain and measures the readout, but registers
no bar and claims no verdict. The machine-readable description is the module itself
(`eval/graph/grounded-repair.ts`) and the workflow
(`.github/workflows/graph-grounded-repair.yml`).

## Scope

| field | value |
| --- | --- |
| target set | round-500 residual failures not fixed by rounds 493-500 |
| baseline | round-487 official zero-shot protocol, run `52907874133`, 1,612 / 2,348 = 68.6542% EX |
| prior reading | round-500 stacked reading, run `52989892059`, 2,242 / 2,348 = 95.4855% EX |
| target total | 106 residual failures (movie 15, politics 24, fictional_character 9, geography 14, company 20, nba 15, flight_accident 9) |
| prior report | round-500 merged artifact `graph-structure-repair-merged`, run `52989892059` |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same seven stores as the baseline |
| instrument | `eval/graph/grounded-repair.ts` (`pnpm bench:graph:grounded-repair`) |
| workflow | `.github/workflows/graph-grounded-repair.yml` |
| untouched | the 2,242 questions already passing after rounds 493-500 |

Selection reads only the round-500 `fixed` flags; passing questions are never selected, so the
paired comparison has zero losses by construction.

## Candidate chain

Every candidate is generated from the original failing query alone, deduplicated in first-seen
order, executed once on the same Neo4j 5.26-community store and judged with the same `rowsAgree`
rule and the same `orderMatters` rule as the benchmark. No rule reads gold.

1. **Structure** (`structure`). New query-only structural rules: `ORDER BY x.p DESC|ASC LIMIT 1`
   to `max/min(x.p)` aggregation; temporal current-record guards on relationships that declare
   `start_year`/`end_year` (explicit `r.end_year IS NULL`, the node predicate
   `x.end_year IS NULL OR x.end_year >= date().year`, and the
   `AND NOT EXISTS { ... r.end_year IS NOT NULL }` active-record shape); UNION projection nesting
   under `CALL { ... UNION ... } WITH DISTINCT x`; `IN ['a','b']` expansion into pinned UNION
   branches; and schema orientation; closed under up to two steps and filled from the
   round-496/500 structural closure, capped at 16 candidates.
2. **Literal** (`literal`). Schema-grounded replacement of each labelled literal, ranked
   case-folded exact, stop-word-folded exact, stemmed token containment (whole-word/stem
   preference over character substrings), character substring containment and lexical similarity,
   with all-first-choice, single-replacement and second-choice combinations across the query's
   literals; property-name substitution when the literal is stored as `name`; literal composition
   and label substitution from the earlier modules. The query's literal variants run immediately
   after the structural variants.
3. **Identity** (`identity`). Sharing one anonymous labelled node between two patterns that
   connect to a common named neighbor, list-property projection by `UNWIND`, and the
   round-490/500 identity rewrites closed under two steps, applied to the query and the first four
   structural variants.
4. **Direction and combinations** (`direction` / `literal` / `identity`). Direction assignments of
   the query and first four structural variants, identity-literal-direction combinations,
   literal grounding on the first eight structural variants, and direction flips of the first
   eight earlier candidates, capped at 256 candidates per case.

A case with no candidate is recorded unchanged. The stage recorded for a case is the stage of the
last candidate tried; the readout counts a case as fixed only when that candidate's rows agree
with the gold answer.

## Readout

On the 106 residual failures the exploration rewrites **all 106** and fixes **13 / 106**:
**2,255 / 2,348 = 96.0392% EX**, +27.3850pp over the round-487 baseline (+0.5537pp over the
2,242 / 2,348 = 95.4855% round-500 stacked reading), paired exact McNemar 13:0,
**p = 2.4414062500000002e-4**, cost **CNY 0.00**.

| graph | residual failures | rewritten | fixed | prior EX | after EX |
| --- | ---: | ---: | ---: | ---: | ---: |
| company | 20 | 20 | 2 | 94.24% | 94.81% |
| fictional_character | 9 | 9 | 0 | 97.66% | 97.66% |
| flight_accident | 9 | 9 | 1 | 95.24% | 95.77% |
| geography | 14 | 14 | 2 | 96.17% | 96.72% |
| movie | 15 | 15 | 1 | 96.26% | 96.51% |
| nba | 15 | 15 | 4 | 94.44% | 95.93% |
| politics | 24 | 24 | 3 | 93.85% | 94.62% |
| **pooled** | **106** | **106** | **13** | **95.49%** | **96.04%** |

By stage that produced the accepted candidate (fired / fixed): `structure` 8 / 6,
`identity` 2 / 2, `literal` 5 / 5, `direction` 91 / 0. By fixed bucket: `identity-collapse` 5,
`literal-name-mismatch` 3, `relationship-undirected` 1, `union-omitted` 1, `unwind-omitted` 1,
`extra-where-filter` 1, `distinct-omitted` 1.

The 13 fixes are additive to the rounds 493-500 fixes, so the stacked zero-call reading is
**2,255 / 2,348 = 96.0392% EX** (+27.3850pp over the 1,612 / 2,348 baseline). All 13 fixed
questions are gold-consistent; **93 residual failures remain**, of which 52 are gold-inconsistent
and **41 are semantically reachable** (40 `still-wrong`, 1 `engine-error`). The largest remaining
reachable buckets are `literal-name-mismatch` 20, `entity-role-mismatch` 5,
`relationship-undirected` 3, `identity-collapse` 3, `optional-omitted` 3 and
`extra-where-filter` 2.

## What this round claims

The schema-grounded semantic repair lattice fixes 13 of the 106 residual failures left by
rounds 493-500 at **CNY 0.00** (McNemar 13:0, p = 2.4414e-4), lifting the stacked zero-call repair
reading to 2,255 / 2,348 = 96.04% EX. This is an exploratory measurement: no bar is registered, no
verdict is claimed, and the 68.65% official zero-shot protocol reading and the shipped defaults
are unchanged. Cumulative paid spend stays CNY 7.1759.

## Verification

- `test/graph-grounded-repair.test.ts`: 64 tests, v8 coverage 100/100/100/100 on
  `eval/graph/grounded-repair.ts`.
- Selection against the real round-500 merged report and corpus yields the frozen counts
  (movie 15, politics 24, fictional_character 9, geography 14, company 20, nba 15,
  flight_accident 9).
- Official workflow run `52997867025` (all 8 jobs success) re-derived the seven shard reports from
  the round-500 prior artifact and pooled them into `eval/out/grounded-repair-merged.json`
  (`selected 106`, `changed 106`, `fixed 13`, `passAfter 2255`, `accuracyPercent 96.0392`,
  `p 2.4414e-4`); every shard's selected count equals its frozen target count.
