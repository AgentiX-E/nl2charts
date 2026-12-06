# Guide 63 — The opt-in APEX budget hint

## The problem this guide fixes

Guide 60 describes APEX's provider-agnostic EXPLORE/REFINE/SQL/CONFIRM loop, and
guide 61 describes the credentialed producer that runs it. On a weak, non-reasoning
model the loop has a measurable failure mode: it keeps issuing EXPLORE actions
until the hard `maxSteps` ceiling instead of converging on a candidate and
confirming it. In the round-277 readout (20 BIRD mini-dev questions,
`deepseek-chat`, `max_steps=6`) only **4/20 traces confirmed (20%)** and **16/20
hit the step limit**, with an average of 5.8 steps. Every deliverable candidate
was wrong, so the paired net against the shipped arm was 0 — but the convergence
failure is real and independent of accuracy.

The cause is visible in the prompt: it told the model to "explore opaque values
before committing" but never said how many turns remained. A model with no sense
of a budget has no reason to stop exploring, so it does not.

## What the hint does

`buildExplorationPrompt` accepts an optional `stepsLeft` argument. When present,
it appends a `Steps remaining: N.` line on every turn, and in the final two
turns adds a hard directive:

```
Steps remaining: 2.
Only 2 steps left: synthesize the candidate with SQL and finish with CONFIRM now; do not start another EXPLORE.
```

The loop (`explore`) forwards this only when `budgetHint` is true. The hint is
**provider-agnostic** — it is ordinary prompt text, injected through the same
`LlmProvider` and executor as every other call — and it changes no executor
boundary, action vocabulary, or safety rule.

## Why it is opt-in and off by default

A convergence hint can cut step count (lowering token cost) but it can also push
a model to confirm prematurely (lowering accuracy). Which way it cuts is an
empirical question, not a design opinion. The production loop therefore keeps
the hint **off by default**, byte-identical to the shipped behaviour. Adopting
it as the default requires an A/B readout showing a confirmation gain without a
net-accuracy regression — evidence-gated, never assumed.

The round-277 dispatch above (20%, 16 step-limit) is the **control** arm. An
A/B dispatch with the hint on is the treatment arm; only a measured improvement
promotes it.

## How to run the treatment arm

Locally, pass the flag to the producer:

```bash
pnpm bench:bird:produce \
  --questions <questions.json> --tables <tables.json> \
  --dpc-out eval/out/dpc-artifact.json --apex-out eval/out/apex-artifact.json \
  --max-steps 6 --budget-hint
```

Or dispatch the `dpc apex produce` workflow with `budget_hint: on`. The APEX
readout already reports `confirmedPct`, `avgSteps` and `net`, which are the three
numbers the A/B compares. The hint adds a few prompt tokens per turn but is
expected to *reduce* the number of turns when it works; the spend gate prices
the run by its `max_steps` upper bound, so an under-priced dispatch cannot pass
regardless of how many turns the model actually takes.

## The A/B decision rule

Promote the hint to the default only if, on the same question set and model:

1. `confirmedPct` rises materially above the control's 20%; and
2. `avgSteps` falls (the convergence lever works as intended); and
3. `net` does not regress below the control.

Until that readout exists, the hint stays off in production. This is the same
evidence-gated discipline used for DPC's `derived` reference mode (guide 62):
a mechanism is not adopted because it is plausible, but because it was measured.

## The A/B result (dispatch 47592223443): the bar was not met

The treatment arm ran on the same 20 mini-dev questions, the same
`deepseek-chat` model and the same `max_steps=6` as the control. Compared with
the control (dispatch 47589792920):

| Metric | Control (hint off) | Treatment (hint on) | Verdict |
|---|---|---|---|
| `confirmedPct` | 20% (4/20) | **0% (0/20)** | regressed |
| `avgSteps` | 5.8 | **6.0** (20/20 hit the ceiling) | regressed |
| `net` | 0 | +2 (2 wins, 0 losses, 18 ties) | apparent gain, see below |

All three promotion criteria had to hold; the first two regressed, so **the hint
is not promoted** and stays off by default.

The `net` of +2 is a counter-intuitive result and was investigated rather than
claimed. Inspecting the treatment traces showed that not one of the 20 runs
reached CONFIRM — every trajectory was `EXPLORE, EXPLORE, EXPLORE, EXPLORE,
SQL, SQL`. The directive "finish with CONFIRM now; do not start another EXPLORE"
did not make the weak model confirm; it made it spend the last two turns
*rewriting the SQL candidate* instead. Two of those extra candidates happened to
be correct (ids 1500 and 1501) while the control produced none, so `net` rose
by two. That is a side effect of emitting one more candidate, not evidence of
better convergence — and two wins over 20 questions is well inside this
repository's measured single-draw noise (~0.99pp). It is recorded as a negative
result, not a SOTA claim.

The hint code stays as an opt-in injection seam — it fixes the genuine defect
that the agent could not see its budget, and it remains available for an A/B on
a reasoning model — but the default is unchanged and no accuracy gain is
claimed from it.

## Root-cause fix (round 279): one action per turn

The counter-intuitive A/B result was traced to the hint's own wording, not to
the model. The prompt declares *"On each turn emit exactly one action"*, but the
late-step directive asked for two mutually exclusive actions in one breath:
*"synthesize the candidate with SQL **and** finish with CONFIRM now"*. Faced with
two instructions, the frozen weak model chose the first (SQL) on both of the
last two turns — hence `SQL, SQL`, no CONFIRM, and a rewritten candidate (the
source of the apparent `net +2`). The control arm, which had no such conflict,
converged `SQL → CONFIRM` normally.

The directive now offers a single conditional action, consistent with the
protocol:

```
Steps remaining: 2.
Only 2 steps left: emit exactly one action now — if the candidate SQL is already
written, finish with CONFIRM; otherwise emit SQL to write the candidate. Do not
start another EXPLORE.
```

This is a contract fix, not a performance claim: the hint remains opt-in and
off by default, so the shipped loop is unchanged. A red-first test (`explore.test.ts`)
asserts the late-step prompt never asks for two actions at once and keeps the
single-action choice; 28/28 green. Whether the corrected wording improves
convergence is still an **empirical, unmeasured** question — it would take a new
A/B dispatch on the frozen model, which is deliberately not spent here. No
leaderboard number or cost figure moved.
