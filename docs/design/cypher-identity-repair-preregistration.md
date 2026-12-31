# Pre-registration: node-identity restoration on the round-487 identity failures (round 491)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**, 690 wrong and
46 engine-error. Round 488 bucketed the 690 wrong answers without a model call: **153 of them
(22.17%) are `identity-collapse`** — the gold query dedups or groups by a whole node variable while
the prediction does the same on a projected scalar property, merging homonyms or double-counting
multiplicities.

Round 490 explored a deterministic, zero-call repair for those 153 failures with three query-only
rules and measured **86 / 153 fixed**. Round 491 registers that mechanism as a confirmatory arm:
the rule text, the frozen per-graph counts, the 24-fix bar and the verdict are fixed before the CI
rerun, and the rerun is the locked reading.

**Provenance.** This registration follows the round-490 exploration and its measured 86/153. It is
therefore a **confirmatory registration**, not a blind pre-registration: the number is already known,
so a cleared verdict claims that the frozen instrument reproduces the exploration and clears a
locked bar — not independent prospective evidence. The machine-readable registration is at
`eval/prearms/cypher-identity-repair.json`.

## Mechanism

| field | value |
| --- | --- |
| mechanism id | `cypher-node-identity-restoration` |
| arm name | `official-zero-shot-node-identity-restoration` |
| parent | `official-zero-shot-neo4j-deepseek-chat` (run `52907874133`, 1,612 / 2,348 = 68.65%) |
| baseline | 1,612 / 2,348 = 68.6542% EX |
| target scope | the 153 wrong questions whose primary bucket is `identity-collapse` (movie 25, politics 9, fictional_character 60, geography 18, company 25, nba 12, flight_accident 4) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same store as the baseline |
| instrument | `eval/graph/identity-repair.ts` (`pnpm bench:graph:identity-repair`) |
| workflow | `.github/workflows/graph-identity-repair.yml` |

The arm parses the predicted query into top-level clauses and looks only at the final `RETURN` or
the last aggregate `WITH`. A query is rewritten only when every grouping item is
`<variable>.<property>` (optionally aliased), all grouping items name one variable, that variable
is bound as a node in a `MATCH` or `OPTIONAL MATCH` pattern, and the query contains no `UNION`;
any other shape is left unchanged. The three rules:

1. `with-distinct-node` — a final `RETURN DISTINCT x.p...` with no aggregate and no `WITH` becomes
   `WITH DISTINCT x RETURN x.p...`;
2. `group-by-node` — a final aggregate `RETURN [DISTINCT] x.p..., agg(...) [AS alias]` with no
   `WITH` becomes `WITH x, agg(...) AS alias RETURN x.p..., alias`;
3. `with-aggregate-group-by-node` — an aggregate `WITH [DISTINCT] x.p AS alias, agg(...)` gains `x`
   as a grouping key.

Every rewritten statement is executed once on the same store and scored with the same `rowsAgree`
rule and the same `orderMatters` rule (the gold query has an `ORDER BY`) as the benchmark.

**No gold leakage.** The rule reads only the predicted query's clause structure and grouping items.
It never reads the gold query, the gold grouping keys or the reference answer.

## Invariants checked before any store work

- the merged report parses and names the round-487 baseline fields;
- the target selection is the graph's `outcome: wrong` failures whose `classifyWrong` primary bucket
  is `identity-collapse`, recomputed from the predicted query and the corpus gold query (the same
  classifier as round 488);
- the per-graph count equals the frozen count above (153 in total), otherwise the arm refuses;
- the merge requires all seven graphs, no duplicate graph, matching mechanism/arm/schema, and
  per-graph counts, case counts and declared `fixed`/`changed` sums that agree with the cases.

## Gate

The arm clears at **24 fixed questions**: **1,636 / 2,348 = 69.68% EX**, +1.02pp over 1,612 / 2,348.
Only wrong identity-collapse questions are rewritten and no passing question is ever executed or
edited, so losses are zero by construction; with 24 wins and 0 losses the paired exact McNemar
p = 1.19e-7, so the count bar implies p < 0.05.

### Cost

The arm makes **zero model calls** and spends **CNY 0.00**; it reads and executes Cypher on the
evaluation store only. There is no provider key in the workflow and no token accounting.

## What the outcome can and cannot claim

A cleared verdict is a **reproducible repair stage reported beside the zero-shot protocol
baseline**: 1,612 + fixed out of 2,348 with the same scorer, the same store and the same corpus.
Because the registration follows round 490's 86/153 reading, it does not add prospective evidence
for the mechanism class; it locks the mechanism, the bar and the verdict so that any later change to
the rules or the counts must move a recorded bar in the open. It does not change the published
official-protocol reading of round 487, which remains the no-repair, no-identity-restoration
baseline. A cleared stage does not claim that the other 537 wrong answers are unaffected by identity
restoration, only that this arm did not touch them. A miss would close this frozen instrument on the
153 cases without tuning it on the same data.

## Verification before dispatch (zero model calls)

- `test/graph-identity-repair.test.ts`: 31 tests covering clause splitting through brackets, quotes
  and backticks, top-level item splitting, node-variable binding, all three rewrite rules and their
  guards, every case reason and error path, the target selection and its refusals, the report
  parser and its refusals, the 24-fix bar at its boundary (23 → `not-cleared`, 24 → `cleared`), the
  pooled accuracy/delta/McNemar computation, CLI parsing, store injection/close and the console
  logger;
- `eval/graph/identity-repair.ts` has 100% statements/branches/functions/lines on the eval coverage
  configuration and its ledger row;
- no model call is made by tests or by the pre-dispatch checks.
