# Guide 60 — APEX agentic exploration

## What this is

APEX-SQL reframes text-to-SQL from a one-shot translation into a dialogue with the
data. An opaque column or value is investigated by running a small exploratory query
against the real database, the finding is folded into a refined hypothesis, a candidate
is synthesized, and the candidate is confirmed before it is returned. The paper calls
this a "performance multiplier": the more capable the underlying model, the more it
gains from being allowed to look. nl2charts implements the **loop**, not a particular
model — it is provider-agnostic by construction.

## The loop

`explore()` from `@agentix-e/nl2charts-ai` runs four actions:

| action | carries | effect |
|---|---|---|
| `EXPLORE` | a read-only SQL query | executed by the injected executor; the observation is fed back |
| `REFINE` | a note | updates the working hypothesis |
| `SQL` | a candidate statement | recorded as the current answer |
| `CONFIRM` | nothing | ends the loop |

Only `EXPLORE` reaches the executor. A `REFINE` note or a `CONFIRM` line that happens to
look like SQL is never run — the model must explicitly label a query as exploration.
This keeps a reasoning step from becoming a data access.

```ts
import { explore } from '@agentix-e/nl2charts-ai';

const result = await explore({
  question: 'How many orders were completed?',
  provider,                       // any LlmProvider — no vendor is named here
  execute: async (sql) => {
    const rows = await runner.sql(sql);   // your read-only executor
    return { sql, rows: rows.rows, text: renderCompact(rows.rows) };
  },
  maxSteps: 8,                    // a hard ceiling: the loop's cost is bounded
});
// result.steps       — every action and observation, for the trace
// result.sql         — the last synthesized candidate
// result.confirmed   — true only when the model reached CONFIRM
// result.reason      — 'confirmed' | 'step-limit' | 'unreadable'
```

`maxSteps` is required. An unbounded agent cannot be priced, and a priced claim is the
only kind this repository publishes. A reply whose action cannot be read ends the loop
as `unreadable` rather than being retried — a silent retry would turn a bounded loop
into an unbounded one.

## Action parsing and prompts

`parseAction(text)` reads the leading action word, tolerating an optional `Action:`
or `step N:` label and decoration (`EXPLORE:`, `**SQL**`, `step 2: SQL.`). The separator
after the action word may be a colon, dash, or period, so `SQL. SELECT 1` is read as
SQL with the statement as its payload — the action reader and the payload reader share
one separator class and can never disagree on where the payload starts. It is anchored
to the start so a sentence that merely mentions "SQL" mid-thought is not read as a command.
`buildExplorationPrompt(question, hypothesis, history)` builds the prompt that asks for
the next action; it shows the four actions, the current hypothesis, and the recorded
history with each EXPLORE observation.

## Composition with existing primitives

The exploration loop composes with what `ai` already ships rather than replacing it:

- `diagnoseFailure` / `classifyFailure` classify an engine rejection that an EXPLORE
  step triggers, giving the loop typed feedback instead of a raw error string.
- `buildEmptyResultFeedback` turns an empty exploratory result into a compact nudge,
  the same primitive the repair turn uses.
- `chooseCandidate` / `rankCandidates` can score the candidates the loop synthesizes —
  the latter is the DPC core from [Guide 59](59-dpc-dual-paradigm.md).

## The readout instrument

`eval/bird/apex.ts` scores a recorded artifact — one trace per question with the loop's
actions, whether it confirmed, the candidate it settled on, and both arms' correctness:

```bash
pnpm bench:bird:apex -- --in eval/out/apex-artifact.json --out eval/out/apex-readout.json
```

The readout reports the paired win/loss/tie net against the single-shot shipped arm,
plus the confirmation rate and average step count (the loop's cost). A nonzero net is
flagged as a finding, not adopted. `text2sql-replication.yml` runs both readouts on
dispatch.

## What this does not claim

No accuracy number is asserted locally. A genuine APEX reading requires a credentialed
arm that runs the loop against the real database under a chosen model and records the
traces. Running the readout without such an artifact is an instrument waiting for data.

See also: [Guide 59 — DPC candidate selection](59-dpc-dual-paradigm.md),
[benchmarks and ablations](../benchmarks.md), [what a reading costs](../cost.md).
