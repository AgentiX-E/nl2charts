# What a failure means, and what to do about it

Three closed sets decide what this library can do. `SERIES_TYPES` says which pictures exist,
`LINT_RULES` says which defects it will name, and `ERROR_CODES` says how it fails. Each is closed on
purpose — an unknown member is a parse error rather than a silent degradation — and closing a list
answers *may I write this*, not *should I*, and not *what now*.

This guide is about the second and third questions, and about the [knowledge
layer](../knowledge/README.md) that answers them for every member of all three sets.

## A diagnostic carries its repair

`lint()` returns issues. An issue has always said what it caught:

```ts
import { lint, toChartIR } from '@agentix-e/nl2charts-chart';

const rows = Array.from({ length: 31 }, (_, index) => ({ region: `r${index}`, sales: index }));
const ir = toChartIR('sales by region', rows);

for (const issue of lint(ir)) {
  console.log(issue.severity, issue.rule, issue.message);
  // warn bar-category-overflow more than 30 categories; a table is easier to read
}
```

Since round 354 the same issue also says what to do:

```ts
console.log(issue.hint);
// Show the top categories and combine the rest, or present the numbers as a table.
```

The two strings are deliberately different jobs. The **message** names the row that broke the rule —
`more than 30 categories`, `7 of 9 cells are text` — because that is the part a caller cannot work out
from the rule's name. The **hint** names the change, and it does not depend on the row at all: it is
the same sentence for every row that rule fires on. It comes from a table total over `LINT_RULES`, so
a rule added without a repair sentence does not compile, and a host that renders an issue already
holds the repair without knowing the table exists.

Severity is the third fact, and it is not on the page: it is decided where each rule fires.
`isRenderable` is false as soon as one `error` appears, which is why the same `lint()` call both
advises and refuses.

## A failure is a code, and the code says whether a retry can help

Every failure crosses a package boundary as an `Nl2ChartsError`: a code from `ERROR_CODES`, a
message, and optional details. Branch on the code, not on the prose — and read what the code promises
about repetition:

| What you got | What it means | Retry the same request? |
|---|---|---|
| `NL2C_E_TIMEOUT` | the statement ran out of time | no — the same statement times out again |
| `NL2C_E_ENGINE_UNAVAILABLE` | the database is not reachable | yes — the question was never the problem |
| `NL2C_E_LLM_UNAVAILABLE` | the endpoint is not reachable | yes |
| `NL2C_E_LLM_TRUNCATED` | the answer budget ran out mid-program | yes, with a larger budget |
| `NL2C_E_LLM_INVALID_RESPONSE` | the reply is not a program | yes, with the format restated |
| `NL2C_E_GUARD_REJECTED` | the statement was refused before it ran | no — rewriting the *question* is the repair, not resending |
| `NL2C_E_INVALID_INPUT` | an argument is missing or mistyped | no |
| `NL2C_E_EMPTY_RESULT` | the query ran and matched nothing | no — the filter or the spelling is wrong |

The full list, with the sentence to show a person and the reason each retry answer is what it is, is
[the error-code page](../knowledge/errors.md). It is generated from the map `openui` already uses to
tell a host what to say, so there is one wording for a code rather than one per consumer.

Two codes are easy to confuse and are worth naming here, because they are split for exactly this
reason:

- `NL2C_E_LLM_TRUNCATED` is a **budget** failure. The model was cut off, and the repair is a number
  this library chose — not the endpoint's fault. Folding it into `NL2C_E_LLM_INVALID_RESPONSE` once
  made an outage guard discard 130 calls that were never made.
- `NL2C_E_EMPTY_RESULT` is a **data** failure. The statement ran and matched nothing. Reporting it as
  an answer turns "the query matched nothing" into "the answer is nothing".

## Watching failures at runtime

The error code is what a caller receives when an operation stops; while it runs, a bounded
repair loop can reject several attempts before the successful one. To observe that process
without parsing logs, pass `observability` to the runner, pipeline, graph asker/generator,
HTTP provider or MCP forwarders:

```ts
import type { ObservabilityOptions } from '@agentix-e/nl2charts-spec';

const observability: ObservabilityOptions = {
  onFailure: (failure) => {
    // failure.stage, failure.failureClass, failure.errorCode?, failure.terminal
    if (failure.terminal) report(failure.stage, failure.failureClass, failure.errorCode);
  },
};
```

`onFailure` receives a `FailureEvent` for every error-ending stage: `failureClass` is one of
the 10 closed `FAILURE_CLASSES` (the diagnosis the repair loop acted on), `errorCode` is
the contract code from `ERROR_CODES` when one was assigned, and `terminal: false` marks an
attempt the loop recovered from while `terminal: true` marks the failure that ended the
request. The same event stream feeds `createMetricsCollector()` for counters and durations,
and [guide 77](77-observability-metrics-and-callbacks.md) documents the full contract.

## Choosing a picture is the third question

`MARKS` says what each of the 22 series types needs — channels, numbers per row, a registered map, a
`renderItem` function. What no type can say is *when to pick it*, and which mistake it invites. That
is [the marks page](../knowledge/marks.md), one section per member:

> `boxplot` — choose it when the answer is a distribution summarised as five numbers per group. It
> needs five numbers per row; the mistake it invites is a table with one measure per row, which is
> what `tuple-columns-missing` names.

## Why these pages cannot drift

They are generated from the sets, not written by hand: `pnpm docs:knowledge` renders four pages from
`SERIES_TYPES`, `MARKS`, `MARK_CHOICE`, `LINT_RULES`, `RULE_KNOWLEDGE` and `ERROR_MAP`, and
`pnpm gate:knowledge` regenerates them in memory and refuses a diff. The gate's self-test tampers with
the render ten ways — a dropped section, a stale one, a changed count, a reworded repair, a removed
row, a flipped retry flag, a deleted page, a lost newline, a reworded paragraph, a file no table
generates — and requires every one to be refused while the untouched render is accepted.

That is the whole point of generating them. A page that is written by hand and describes a closed set
is a second copy of that set, and this repository has already paid for that shape of bug: the README
index listed 45 of 72 guides for twenty-five rounds, and every uniqueness assertion about it passed.

## What the pages do not claim

No measured number. A sentence like "preferred on 61% of rows" is a reading, and a reading needs a
split, a model and a corpus before it means anything; those live in
[the benchmark register](../benchmarks.md), where the coordinate is stated. No severity per rule, for
the reason above. And no wording that reaches a model: the strings a measured prompt sends live with
the arm that measured them, because editing a prompt and editing its measurement are two different
acts.
