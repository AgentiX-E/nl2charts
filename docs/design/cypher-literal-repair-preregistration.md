# Pre-registration: database-grounded literal repair on the round-487 literal failures (round 489)

## Question

Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat` over all 2,348
questions on the official Neo4j 5.26-community stores: **1,612 / 2,348 = 68.65% EX**, 690 wrong and
46 engine-error. Round 488 bucketed the 690 wrong answers without a model call: **190 of them
(27.54%) are `literal-name-mismatch`** — the model writes a string literal the stored graph does not
hold (`'Action'` where the store holds `'action film'`, `'Center'` where it holds `'center'`,
`'Future Diary'` where it holds `'Future Diary universe'`).

Round 489 asks one bounded question: **can the store itself repair those literals, with no model
call and no gold information?**

The registration is machine-readable at `eval/prearms/cypher-literal-repair.json`.

## Mechanism

| field | value |
| --- | --- |
| mechanism id | `cypher-literal-grounded-repair` |
| arm name | `official-zero-shot-literal-grounded-repair` |
| parent | `official-zero-shot-neo4j-deepseek-chat` (run `52907874133`, 1,612 / 2,348 = 68.65%) |
| baseline | 1,612 / 2,348 = 68.6542% EX |
| target scope | the 190 wrong questions whose primary bucket is `literal-name-mismatch` (movie 32, politics 16, fictional_character 22, geography 52, company 30, nba 34, flight_accident 4) |
| model / provider | none — zero model calls, zero tokens |
| engine | Neo4j 5.26-community, the same store as the baseline |
| instrument | `eval/graph/literal-repair.ts` (`pnpm bench:graph:literal-repair`) |
| workflow | `.github/workflows/graph-literal-repair.yml` |

For each target question the arm parses the predicted query's string literals and resolves, for each
literal, the property it is compared against and the label the query binds to that property: a
literal inside a node pattern reads that pattern's property map (default `name`) and that pattern's
label (or the label the same variable carries elsewhere in the query); a literal outside a pattern
needs `variable.property <op>` or `variable.property IN [...]` in front of it. A literal whose label
cannot be resolved is left unchanged.

It then asks the store for the distinct string values of that property on that label and applies a
fixed ladder, first rung with exactly one distinct match wins:

1. **case-folded equality** — `Center` → `center`;
2. **diacritic-, case- and punctuation-folded equality** — `comedy-drama` → `comedy drama`;
3. **stop-word-folded equality** — with `a`, `an`, `and`, `of`, `the` dropped;
4. **affix expansion in either direction** — `Future Diary` → `Future Diary universe`,
   `Lake Teletskoe` → `Teletskoe`.

A rung with zero matches falls through; a rung with two or more distinct matches **abstains** and
leaves the literal unchanged, so a vocabulary holding both spellings never picks one at random. A
literal the store already holds verbatim is never edited. Every rewritten statement is executed once
on the same store and scored with the same `rowsAgree` rule and the same `orderMatters` rule (the
gold query has an `ORDER BY`) as the benchmark.

**No gold leakage.** The rule reads the predicted query, the schema-independent query structure and
the store's own values. It never reads the gold query, the gold literal or the reference answer.

## Zero-call headroom before the arm

Before registration the oracle ceiling of any literal-only edit was measured with zero model calls:
for each of the 190 cases the differing predicted literals were replaced one-to-one with the gold
literals (at most four distinct literals, tried as bijections) and the edited statement was executed
on the same Neo4j 5.26 store.

| graph | literal failures | oracle literal substitution |
| --- | ---: | ---: |
| movie | 32 | 24 |
| politics | 16 | 5 |
| fictional_character | 22 | 12 |
| geography | 52 | 35 |
| company | 30 | 16 |
| nba | 34 | 21 |
| flight_accident | 4 | 0 |
| **total** | **190** | **113** |

The oracle ceiling is **113 / 190 = 59.47%** (1,725 / 2,348 = 73.47% EX) and uses gold knowledge the
arm does not have; it bounds the mechanism from above, not its expected yield. The other 77
literal-mismatch cases fail for structural reasons that no literal edit can repair, and the 46
engine-error cases are outside the scope of the arm.

## Invariants checked before any store work

- the merged report parses and names the round-487 baseline fields;
- the target selection is the graph's `outcome: wrong` failures whose `classifyWrong` primary bucket
  is `literal-name-mismatch`, recomputed from the predicted query and the corpus gold query (the same
  classifier as round 488);
- the per-graph count equals the frozen count above (190 in total), otherwise the arm refuses;
- the merge requires all seven graphs, no duplicate graph, matching mechanism/arm/schema, and
  per-graph counts, case counts and declared `fixed`/`changed` sums that agree with the cases.

## Gate

The arm clears at **24 fixed questions**: **1,636 / 2,348 = 69.68% EX**, +1.02pp over 1,612 / 2,348.
Only wrong literal-mismatch questions are rewritten and no passing question is ever executed or
edited, so losses are zero by construction; with 24 wins and 0 losses the paired exact McNemar
p = 1.19e-7, so the count bar implies p < 0.05. The oracle ceiling (113) is well above the bar, so a
miss would say the deterministic ladder — not the mechanism class — is the limit.

### Cost

The arm makes **zero model calls** and spends **CNY 0.00**; it reads and executes Cypher on the
evaluation store only. There is no provider key in the workflow and no token accounting.

## What the outcome can and cannot claim

A cleared arm is a **repair stage reported beside the zero-shot protocol baseline**: 1,612 + fixed
out of 2,348 with the same scorer, the same store and the same corpus. It does not change the
published official-protocol reading of round 487, which remains the no-repair, no-grounding baseline.
A cleared stage does not claim that the other 500 wrong answers are untouched by literal grounding,
only that this arm did not touch them. A miss closes the deterministic literal-grounding axis in
writing and no ladder extension is tuned on the same 190 cases.

## Verification before dispatch (zero model calls)

- `test/graph-literal-repair.test.ts`: 59 tests covering literal scanning and escaping, property and
  label context resolution (pattern maps, default name, variable binding, `IN` lists, comparison
  operators, multi-label, unbound variables, function calls), folding, every rung of the ladder
  including ambiguity and empty folds, value-source caching and non-string filtering, query
  rewriting, every case reason, baseline-bar merge verdicts, exact McNemar, the report parser and
  its refusals, CLI parsing, store injection/close, and the console logger;
- `eval/graph/literal-repair.ts` has 100% statements/branches/functions/lines on the eval coverage
  configuration and its ledger row;
- no model call is made by tests or by the pre-dispatch checks.
