# Pre-registration: conditional second Cypher repair turn on the round-1 residual (round 484)

## Question

Round 477's single database-grounded repair turn fixed 92 of the 331 post-clause CypherBench
failures, moving the shipped arm from **2,017 / 2,348 = 85.90%** to **2,109 / 2,348 = 89.82%**
(+3.92pp, ¥0.3821). The arm passed CypherGuard's published 88.50% reference on the same frozen
corpus and denominator.

The round-477 report leaves **239 residual failures**: 220 wrong, 17 engine errors and 2
unrepairable (no recorded statement). Two of those carry no statement and cannot be re-asked, so
the actionable residual is **237 questions**. Round 482's zero-call analysis of those 237 failures
found a second turn worth measuring: at the round-1 fix rate (27.79%) it would recover about 66,
at half that rate about 33, and the +1.0pp bar needs **24** — a required fix rate of 10.13%. The
projected cost at the round-1 per-question token basis is ¥0.2736 (¥0.4104 with the 1.5 safety
multiple), inside a CNY 1.00 slice cap and a CNY 2.00 full cap.

Round 484 pre-registers that second turn as a conditional arm: one call on each actionable residual
failure, nothing else changed, gated by a deterministic 120-failure slice.

The registration is machine-readable at `eval/prearms/cypher-repair-turn2.json`.

## Mechanism

| field | value |
| --- | --- |
| mechanism id | `cypher-failure-repair-turn-2` |
| arm name | `llm-link-exemplar-mask-resolve-retry-arrow-clauses-repair-turn2` |
| parent | `llm-link-exemplar-mask-resolve-retry-arrow-clauses` |
| frozen baseline run | `49479122908` (three samples, seven graphs, `deepseek-chat`) |
| round-1 repair run | `52867135611` (single repair turn, 92 fixed, 2,109/2,348 = 89.82%) |
| baseline | 2,109 / 2,348 = 89.8211% after repair turn 1 |
| actionable residual | 237 failures: company 37, fictional_character 70, flight_accident 7, geography 37, movie 35, nba 9, politics 42 |
| model / provider | `deepseek-chat`, DeepSeek, temperature 0, max 1,024 output tokens |
| calls | exactly 1 on each selected actionable residual; 0 on the 2,017 baseline passes and the 92 turn-1 fixes |
| instrument | `eval/graph/repair-turn2.ts` (`pnpm bench:graph:repair-turn2`) |
| workflow | `.github/workflows/graph-repair-turn2.yml` |

For each selected failure the prompt contains, in one user message, the round-1 prompt shape:

1. the same schema DDL the shipped generator sees (`schemaDdl(graphSchema, 'cypher', 'ddl', false)`);
2. the question;
3. the statement round 1 produced — `repaired` when round 1 returned a query, otherwise the
   recorded statement;
4. the actual database response to that statement: up to three preview rows with each cell
   clipped at 80 characters, a statement that ran with zero rows, or the engine refusal.

The reply contract is unchanged: `{"query": "<one read-only Cypher statement>", "kind":
"<TABLE|SCALAR|SERIES|BOOLEAN|GRAPH|EMPTY>"}`, parsed by `planFromReply`. The repaired query is
executed on the same Neo4j store and judged by the same `rowsAgree` rule (`orderMatters` iff the
gold query has an `ORDER BY`) used by the benchmark.

**No gold leakage.** The prompt contains no gold query and no reference answer.

## Invariants checked before any model call

The arm reads the seven `graph-repair-shard-<graph>-full` shard reports from run `52867135611`
and refuses to run unless, per graph:

- the shard is a full-stage report for that graph;
- the count of `fixed: true` cases equals the shard's `fixed` field and the frozen round-1 count;
- `replay.after.passed + fixed` equals the frozen round-1 passed count;
- the actionable residual rebuilt from the shard and the released corpus equals the frozen count
  (237 in total, per-graph counts above).

## Gates before money is spent

### Deterministic slice

The slice is the first 120 actionable residual failures by per-graph
`sha256(graph + NUL + qid)` ascending order, with fixed per-graph quotas: company 19,
fictional_character 35, flight_accident 3, geography 19, movie 18, nba 5, politics 21 (total 120).
The slice is cleared only when the pooled report has `selected = 120`, `fixed >= 13`, every graph
report allowed its measured cost, and the pooled cost is within CNY 1.00. Thirteen is
`ceil(120 * 24 / 237)`, the same fix rate the full bar requires.

The full stage is refused unless it is handed a merged slice report that names `stage: slice`,
`verdict: cleared`, `selected: 120` and `fixed >= 13`; the field check is enforced in the arm
(`--slice-report`) and re-run in the workflow with `--check-slice` before any graph is fetched.

### Full stage

The full stage asks all 237 actionable residual failures and clears only at **24 fixed**:
**2,133 / 2,348 = 90.84%**, +1.02pp over 2,109/2,348, with every graph report allowed and pooled
measured cost within CNY 2.00. With zero losses the paired exact McNemar p for 24 wins against 0
losses is 1.2e-7, so the count bar implies p < 0.05.

### Cost gates

The stage cap is allocated across the seven graphs in proportion to their question counts, floored
to four decimals so the allocations sum to no more than the stage cap. Before the first model call
the arm prices the prompt from the rendered schema length and a fixed reply budget; if
`1.5 x estimate` exceeds the graph allocation, it throws. After the run, the measured bill from
the provider's own token counts is compared with the allocation; an overrun sets
`gate.allowed = false` and the CLI exits 3. The merge independently checks the pooled cost against
the stage cap.

| stage | global cap | questions | per-question cap share (approx.) |
| --- | ---: | ---: | ---: |
| slice | CNY 1.00 | 120 | CNY 0.0083 |
| full | CNY 2.00 | 237 | CNY 0.0084 |

## What the outcome can and cannot claim

The arm is measured against its own round-1 result on the same corpus, denominator, model and
scoring rule, so the paired comparison is exact: every fixed question is a win and there are no
losses by construction. Clearing 2,133/2,348 would be reported as a further improvement of the
shipped arm under a bounded second repair turn; missing the bar closes the second-turn axis in
writing and no further repair turns are attempted within the remaining budget.

## Verification before dispatch (zero model calls)

- `test/graph-repair-turn2.test.ts`: 31 tests covering the registration invariants and cap
  allocations, round-1 report loading and refusals, residual reconstruction and frozen-invariant
  checks, deterministic slice selection, pre-call and post-call gates, provider/parse/engine error
  isolation, merge verdicts and exact McNemar, CLI parsing, slice-report hard gate, merge output,
  default logger and check mode.
- `eval/graph/repair-turn2.ts` has 100% statements/branches/functions/lines on the eval coverage
  configuration; the eval coverage ledger records the new file.
- No model call is made by tests or by the pre-dispatch checks.
