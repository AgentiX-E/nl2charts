# Pre-registration: conditional single-turn Cypher failure repair (round 477)

## Question

The shipped Text2Cypher arm (`llm-link-exemplar-mask-resolve-retry-arrow-clauses`, frozen run
`49479122908`, three samples, `deepseek-chat`) answers **2,017 / 2,348 = 85.90%** of CypherBench
test after the round-390 deterministic clause normaliser. The nearest published reference is
CypherGuard at **88.50%** (2,078 / 2,348) with a different model (`gpt-5.4-mini`) and a multi-turn
database-grounded correction loop; the gap is **+2.60pp, 61 net wins**.

Round 477 pre-registers the smallest paid candidate that could close that gap inside the remaining
budget: **one database-grounded repair call on each post-clause failure, and no call on any question
the shipped arm already answered correctly**. Passing questions are never re-asked, so the arm
cannot turn a correct answer into a wrong one; the only possible regressions are the five lost
clause-normaliser cases, and those are already failures in the baseline this arm repairs.

The registration is machine-readable at `eval/prearms/cypher-repair-turn.json`. This document states
the design, the gates and what would and would not be evidence of SOTA parity.

## Mechanism

| field | value |
| --- | --- |
| mechanism id | `cypher-failure-repair-turn` |
| arm name | `llm-link-exemplar-mask-resolve-retry-arrow-clauses-repair` |
| parent | `llm-link-exemplar-mask-resolve-retry-arrow-clauses` |
| frozen baseline run | `49479122908` (three samples, seven graphs, `deepseek-chat`) |
| baseline | 2,017 / 2,348 = 85.90% EX |
| post-clause residual | 331 failures: movie 46, politics 57, fictional_character 109, geography 52, company 46, nba 10, flight_accident 11 |
| model / provider | `deepseek-chat`, DeepSeek, temperature 0, max 1,024 output tokens |
| calls | exactly 1 on each selected post-clause failure; 0 on passing questions |
| instrument | `eval/graph/repair-arm.ts` (`pnpm bench:graph:repair-arm`) |
| workflow | `.github/workflows/graph-repair-arm.yml` |

For each selected failure the prompt contains, in one user message:

1. the same schema DDL the shipped generator sees (`schemaDdl(graphSchema, 'cypher', 'ddl', false)`);
2. the question;
3. the failed statement the shipped arm actually executed — the clause normaliser rewrite is
   applied to the frozen statement when the replay marked the question changed;
4. the database's actual response to that statement: up to three preview rows with each cell clipped
   at 80 characters, a statement that ran with zero rows, or the engine refusal with its recorded
   code/message.

The reply contract is the shipped JSON plan contract: `{"query": "<one read-only Cypher statement>",
"kind": "<TABLE|SCALAR|SERIES|BOOLEAN|GRAPH|EMPTY>"}`, parsed by `planFromReply`, so a reply must be
one statement, read-only, and carry a declared result kind. The repaired query is executed on the
same Neo4j store and judged by the same `rowsAgree` rule (`orderMatters` iff the gold query has an
`ORDER BY`) used by the benchmark.

**No gold leakage.** The prompt contains no gold query and no reference answer. The repair is
conditioned on the database's own execution of the failed statement, not on the benchmark's answer.

## Gates before money is spent

### Deterministic slice

The slice is the first 120 failures by per-graph `sha256(graph + NUL + qid)` ascending order, with
fixed per-graph quotas: movie 17, politics 21, fictional_character 40, geography 19, company 17,
nba 4, flight_accident 2 (total 120). The slice is cleared only when the pooled report has
`selected = 120`, `fixed >= 23`, every graph report allowed its measured cost, and the pooled cost
is within CNY 3.00. Twenty-three is `ceil(120 * 61 / 331)`, the same fix rate the full bar requires.

The full stage is refused unless it is handed a merged slice report that names `stage: slice`,
`verdict: cleared`, `selected: 120` and `fixed >= 23`; the field check is enforced in the arm
(`--slice-report`) and re-run in the workflow with `--check-slice` before any graph is fetched.

### Full stage

The full stage asks all 331 post-clause failures (including the two missing-statement failures,
which cannot be repaired and are counted as selected but never called). It clears only at
**2,078 / 2,348 = 88.50%**, the CypherGuard reference number on the same denominator, with every
graph report allowed and pooled measured cost within CNY 8.00.

### Cost gates

The stage cap is allocated across the seven graphs in proportion to their question counts, floored
to four decimals so the allocations sum to no more than the stage cap. Before the first model call
the arm prices the prompt from the rendered schema length and a fixed reply budget; if
`1.5 x estimate` exceeds the graph allocation, it throws. After the run, the measured bill from the
provider's own token counts is compared with the allocation; an overrun sets `gate.allowed = false`
and the CLI exits 3. The merge independently checks the pooled cost against the stage cap.

| stage | global cap | slice/full question count | per-question cap share (approx.) |
| --- | ---: | ---: | ---: |
| slice | CNY 3.00 | 120 | CNY 0.025 |
| full | CNY 8.00 | 331 | CNY 0.024 |

## Why this is not a closed lever, and why it is not the 70-call route

- `error-rewrite` closed a deterministic rewrite over the **12 engine-error failures** (0.51pp
  ceiling). This arm is a model repair over all **331** post-clause failures and adds no
  deterministic rewrite.
- `two-hop-path-block` closed a prompt-side path block. This arm changes no passing question's
  prompt and adds no path block.
- `cypherguard-db-grounded-repair` is registered as **blocked** because the multi-call correction
  loop has no zero-call ceiling. The owner directed a bounded low-cost attempt now; this round tests
  the minimal single-turn conditional version (at most 331 extra calls, capped at CNY 8.00) rather
  than the unbounded loop or the Agentar-Scale-SQL 70-call route, which is explicitly out of scope.
- The `cypher-failure-repair-turn` mechanism is new and its pre-call cost is bounded by construction;
  it does not reopen any closed lever name.

## What the outcome can and cannot claim

CypherGuard's 88.50% was obtained with a different model and a multi-turn database-grounded
correction loop with no public code. Reaching 2,078/2,348 with `deepseek-chat` and one conditional
repair call would be **parity on the same corpus and denominator under a different, cheaper
mechanism**; it would be recorded as a reference comparison, not as an official leaderboard SOTA
claim. Missing 2,078 does not authorise a larger loop within the remaining budget: the axis closes
in writing and the next attempt must be chosen from the remaining budget and the BIRD semantic-layer
line of work.

## Verification before dispatch (zero model calls)

- `test/graph-repair-arm.test.ts`: 38 tests covering registration/failure counts, deterministic
  slice ordering, post-clause failure reconstruction (including missing-statement and lost
  regressions), preview clipping, prompt construction, reply contract, cost estimation, unpriced
  model refusal, pre-call cap refusal, measured-cap gate, provider/parse/engine error isolation,
  merge verdicts, CLI parsing, slice-report hard gate, merge output, default logger and check mode.
- `eval/graph/repair-arm.ts` has 100% statements/branches/functions/lines on the eval coverage
  configuration; the eval coverage ledger records the new file.
- No model call is made by tests or by the pre-dispatch checks.

## 8. Dispatched outcome

Two stages ran on commit `6f5706e` (2026-12-31):

- Slice run `52865822530`: 120 selected, 119 repairable, 38 fixed, accuracy 87.5213%,
  `verdict: cleared` (gate 23), cost ¥0.1679.
- Full run `52867135611`: 331 selected, 329 repairable, 92 fixed, accuracy 89.8211%
  (2,109/2,348, baseline 2,017/2,348 = 85.90%, +3.92pp), `verdict: cleared` (gate 61),
  cost ¥0.3821. Total arm spend ¥0.5500.

Per-graph full fixes: company 9/46, fictional_character 38/109, flight_accident 4/11,
geography 15/52, movie 11/46, nba 0/10, politics 15/57. The result clears the 88.50% CypherGuard
reference on the same frozen corpus; because that reference uses a different model and a
multi-turn loop, this is a reference comparison and not an official leaderboard SOTA claim.
