# The microglia connector fixture: a memory flywheel driven by observability

`nl2charts` already reports every fact a memory layer needs while a question runs: the trace a
request belongs to, the attempt each stage belongs to, whether a failure ended the operation,
its class and its code. What a host that embeds a memory flywheel still needs is a connector
that turns those facts into the lifecycle the flywheel consumes and puts a recalled rule in
front of the model at the one moment that helps.

**That connector is host-side, not product-side.** It lives in the repository as
`test/fixtures/microglia/bridge.ts` — a fixture, imported by no published package — and the
compatibility test `test/fixtures/microglia/connector.test.ts` runs it against the real linked
microglia 1.0.0 package inside the CI gate suite. The product side exposes only generic host
hooks (`PipelineOptions.observability`, `PipelineOptions.onTraceStart`,
`PipelineOptions.recallOnFailure`, `PipelineCallbacks` and `PromptOptions.knowledge`) and
mentions no memory product. A host copies the fixture (or writes its own connector against the
same hooks) in its own repository; nl2charts ships no microglia vocabulary, no microglia
import and no dependency on the unpublished package.

Three questions, one connector:

1. **How does memory hear about a request?** `observability` reports traces, attempts and
   failures; the bridge opens one microglia task per trace and one run per attempt, and closes
   failed runs with their failure class as the outcome code.
2. **When does memory speak?** After a failed, repairable attempt — never before the first
   answer. `recallOnFailure` resolves a block that is appended to the repair turn; an empty
   pack leaves the prompt byte-identical.
3. **How does a correction get back in?** `record()` files the answer that was accepted and
   `edit()`/`rate()`/`clarify()`/`abstain()`/`outcome()` record what a user or evaluator said
   about it, against that accepted run.

The bridge makes **zero model calls and zero database calls**.

## The seam: four hooks, one bridge

```ts
import { createPipeline } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, SchemaTable } from '@agentix-e/nl2charts-ai';
// Host-side fixture, copied into the host repository. Not exported by any package.
import { createMicrogliaBridge } from './fixtures/microglia/bridge.js';
import type { MicrogliaHost } from './fixtures/microglia/bridge.js';

declare const provider: LlmProvider;
declare const microglia: MicrogliaHost;
declare const question: string;
declare const schema: readonly SchemaTable[];

const bridge = createMicrogliaBridge({
  microglia,
  task: 'query',
  model: 'your-model',
  promptVersion: 'sql-v3',
  scopeOf: ({ schemaDigest }) => ({ schemaDigest }),
});

const pipeline = createPipeline({
  provider,
  observability: bridge.observability,
  onTraceStart: bridge.onTraceStart,
  recallOnFailure: bridge.recallOnFailure,
});

const answer = await pipeline.ask({ question, schema });
if (answer.traceId !== undefined) {
  await bridge.record(answer.traceId, { sql: answer.sql });
}
await bridge.flush();
```

| hook | where it is passed | what it adds |
|---|---|---|
| `bridge.observability` | `PipelineOptions.observability` (any surface's `observability`) | opens a task per trace, a run per attempt, closes failed runs with `failureClass` and a terminal task as `abandoned` |
| `bridge.onTraceStart` | `PipelineOptions.onTraceStart` | binds the question and a deterministic schema digest to the trace before the first stage |
| `bridge.recallOnFailure` | `PipelineOptions.recallOnFailure` | recalls keyed by the failure class and returns the block for the repair turn |
| `bridge.record(...)` | after `ask` resolves, keyed by `AskResult.traceId` | completes the final run with the answer and accepts the task |

`AskResult.traceId` is present exactly when a trace was allocated — which is always true with the
bridge, because its `observability` object defines both callbacks. A pipeline without
`observability` reports no trace id and the bridge is not involved.

The pipeline seams are small and optional:

| option / field | owner | rule |
|---|---|---|
| `PipelineOptions.onTraceStart` | `packages/ai/src/pipeline.ts` | called once per `ask` after the trace opens; a throwing hook is swallowed |
| `PipelineOptions.recallOnFailure` | `packages/ai/src/pipeline.ts` | called on a failed, repairable attempt before the next turn is assembled; absent, throwing or empty leaves the repair message byte-identical |
| `AskResult.traceId` | `packages/ai/src/pipeline.ts` | present only when the request ran under an observer |
| `PromptOptions.knowledge` | `packages/ai/src/pipeline.ts` | a static `Recalled knowledge:` block placed after the data hints and above the question; empty adds no heading |
| `RepairFailure` / `TraceStart` | `packages/ai/src/pipeline.ts` | the shapes handed to the two hooks |

## Driving the same lifecycle through `PipelineCallbacks`

The bridge also exposes `bridge.callbacks` for hosts on the v2 callback contract. The task,
attempt and result lifecycle is the same; `observe.result` archives the accepted answer
automatically, so `record()` is only needed on the legacy observation path.

```ts
import { createMicrogliaPromptCallbacks } from './fixtures/microglia/recall.js';

const bridge = createMicrogliaBridge({ microglia, task: 'query' });
const pipeline = createPipeline({
  provider,
  callbacks: {
    ...bridge.callbacks,
    // repair.hint wraps the same recallOnFailure; prompt.augment stays off by default.
    ...createMicrogliaPromptCallbacks(bridge),
  },
});

const answer = await pipeline.ask({ question, schema });
// observe.result queued run.complete + task.complete(accepted); edit/rate may follow at once.
await bridge.edit(answer.traceId as string, { sql: answer.sql }, { note: 'reviewed' });
await bridge.flush();
```

`createMicrogliaPromptCallbacks(bridge, { promptAugment: true })` opts into a `prompt.augment`
block rendered as `## Recalled context`; with the default `false` no prompt callback is installed.
Empty, suppressed, throwing or timed-out recalls resolve to `undefined`, leaving the first and
repair prompts byte-identical. `bridge.callbacks` node hooks drive `generate`/`repair` attempts,
`diagnose` supplies the failure class, `observe.result` accepts the task and `observe.error`
abandons it. Host dimensions reach `scopeOf` only so an explicit mapping can choose low-cardinality
keys; they are never copied into a recall scope automatically. The callback consistency tests live
in `test/fixtures/microglia/callbacks.test.ts` and `connector.test.ts`.

## Linking microglia before it is published

Microglia is version 1.0.0 and not on npm yet: the repository pins commit `d7b1744`. The fixture deliberately
types the host structurally (`MicrogliaHost` has only `recall` and `openTask`), so the host-side
connector and its compatibility test can run today and pass the published instance tomorrow
without a code change.

Until the release:

- Build microglia from a checkout of `AgentiX-E/microglia` (`pnpm install --frozen-lockfile && pnpm build`)
  and link its `packages/microglia` package into the host (`pnpm link ../microglia/packages/microglia`
  or a workspace `link:` dependency). The open Microglia instance it exports satisfies
  `MicrogliaHost` directly.
- This repository's `quality` CI job clones microglia at the pinned commit `d7b1744` (microglia 1.0.0) into
  `../microglia`, builds it, and runs the fixture compatibility test against the real package
  as part of the ordinary test gate (`vitest.config.ts` includes the test glob under `test/`).
  After the first npm release the linking step is removed; the test keeps running against the
  registry package, and the callback consistency tests link the same checkout. No product package
  imports either the fixture or microglia.
- `deepseek` or any other model choice stays on the nl2charts side; microglia receives only the
  `model` provenance string the host passes in options.

The real package's `recall()` returns an object satisfying `MicrogliaKnowledgePack`
(`rendered`, `ids`, `hash`, `tokens`, optional `truncated` and `suppressed`). Nothing in the
bridge imports its classes or types, so a minor API change in microglia surfaces as a type
error at the host call site, not inside a query.

## What the bridge does with each event

One `ask` (one trace) opens one microglia task (`taskId = traceId`, `taskType = options.task ?? 'query'`).
Each generation attempt is one run, numbered 1, 2, … in the order attempts begin.

| moment | observability / pipeline signal | microglia call |
|---|---|---|
| trace opens | `onTraceStart` | `openTask({ taskId, taskType, sessionId? })` |
| first stage starts (`generate` or any earlier stage) | `StageEvent` start with a new trace | `task.begin({ attempt: 1, input: { question, schemaDigest }, metadata: { traceId }, … })` |
| a generation attempt fails and a repair follows | non-terminal `FailureEvent` then next `generate`/`repair` start with a higher `attempt` | `run.complete({ failed: true, stage, failureClass, errorCode? })`, then `run.outcome(false, failureClass, stage[:errorCode])` |
| a failure ends the request | `FailureEvent` with `terminal: true` | `run.complete(...)` then `task.complete({ status: 'abandoned', reasonCode: failureClass })` |
| the answer is recorded | `bridge.record(traceId, output, meta?)` | `run.complete(output, { ...meta, traceId, attempt })` then `task.complete({ status: 'accepted' })` |
| user or evaluator feedback | `bridge.edit/rate/clarify/abstain/outcome` | forwarded to that accepted run |

Three details make the lifecycle reliable:

- **Every write is serialised per trace.** `enqueue()` chains run completions, feedback and
  `task.complete()` on one tail promise, so the store never sees an outcome before the run that
  owns it is completed. `bridge.flush()` awaits every queued write.
- **A failed attempt is labelled as cheaply and strongly as microglia allows.** The failure
  class becomes the outcome code (`reasonCode` on the task when it is abandoned) and the
  `complete` output records the stage, class and code. This is the label microglia's rule
  interpreter turns into a negative statement scoped by `reasonCode`.
- **A closed trace is a closed trace.** `record()` after a terminal failure throws
  `microglia bridge: trace '<id>' is already closed`; feedback before `record()` throws
  `microglia bridge: record the answer for trace '<id>' before feedback`; an unknown trace throws
  `microglia bridge: no trace '<id>' to …`. These are caller errors and are not swallowed.

`schemaDigestOf()` hashes `{ table, columns: ["name:type", …] }` with FNV-1a 32-bit and formats
it as `fnv1a-xxxxxxxx`, so equal schemas produce equal digests across runs and platforms.

## When memory is injected

Microglia's own public measurement on BIRD Mini-Dev is the reason for the timing: a knowledge
pack placed before the first answer cost **−3.7pp** over four significant runs, while the same
pack placed after a failed answer cost **0.0pp** over six runs. The connector therefore recalls
only on a non-terminal failure, through `PipelineOptions.recallOnFailure`:

```ts
const recalled = await bridge.recallOnFailure(failure);
```

`failure` carries `traceId`, `question`, the 1-based `attempt`, `failureClass`, optional
`errorCode`, the one-line `diagnosis` and the rejected `sql`. The bridge calls:

```ts
host.recall({
  task: taskType,
  text: failure.question,
  scope: {
    ...scopeOf({ question, schemaDigest?, failureClass, errorCode? }),
    // schemaDigest is filled from the trace unless scopeOf returned its own
    reasonCode: failureClass,
  },
  ...options.recall,
});
```

and returns `pack.rendered` when it is non-empty. The pack is cached for the next attempt and
passed to `task.begin({ pack })` as provenance. Empty and suppressed packs both render as `''`,
so the bridge returns `undefined`; the pipeline then builds the repair message exactly as if no
hook existed. Setting `recallOnFailure: false` turns recall off while still recording runs,
outcomes and feedback.

The repair user message becomes `diagnosis` followed by a blank line and the block only when the
block is non-empty. `PromptOptions.knowledge` is available for a host that already has a static
or externally placed pack; it renders under a `Recalled knowledge:` heading after the data
hints and before the question, in the same place the diagnostic goes last. An empty value adds
no heading and leaves `buildSqlPrompt` byte-identical.

## Recording what a user said

All five feedback methods take the `traceId` of an answer already filed with `record()` and
forward to the same run handle. The optional trailing object is microglia's feedback options
(`actor`, `at`, `trustCeiling`), plus `note` for `edit` and `comment` for `rate`.

| method | use it for |
|---|---|
| `bridge.edit(traceId, after, { note? })` | a user corrected the statement; `after` is the corrected microglia JSON |
| `bridge.rate(traceId, 'up' \| 'down', reasons?, { comment? })` | a thumbs verdict, optionally with reason codes |
| `bridge.clarify(traceId, question, answer)` | a user explained a term the request used; two corroborated clarifications are the shortest path to an active lexicon rule |
| `bridge.abstain(traceId, reason)` | the request could not be answered in this deployment |
| `bridge.outcome(traceId, ok, code?, detail?)` | an explicit execution outcome, for example downstream verification |

`record()` itself can also carry a `meta` object merged ahead of `traceId` and `attempt` in the
run's completion metadata. `bridge.outcome()` is for a recorded answer; the failures the bridge
observes itself are already filed as outcomes when each failed attempt closes.

## The scope seam, and why nothing crosses domains

The bridge fills only the transport-level scope keys (`task`, `reasonCode`). Every
domain-specific dimension is supplied by the host through `scopeOf`, which receives the
question, the trace's `schemaDigest`, the failure class and the optional error code and returns
any of microglia's `MicrogliaKnowledgeScope` fields except `task` and `reasonCode` (for example
`domain`, `intent`, `field`, or a host-chosen `schemaDigest` override). A host with no domain
dimension omits `scopeOf`; recall then scopes on `task`, `schemaDigest` and `reasonCode` alone.

Neither side learns the other's vocabulary:

- `test/fixtures/microglia/bridge.ts` imports nothing from microglia, and its types are local
  structural contracts. Nothing under `packages/` imports the fixture.
- It contains no SQL keyword, column name, chart type or benchmark word; the only strings it
  writes are lifecycle labels (`failed`, `accepted`, `abandoned`, stage names and failure
  classes that already belong to nl2charts' observability contract).
- The `MicrogliaHost` interface is the minimum two methods the connector calls; the production
  facade and any test double satisfy it.

## Operational guarantees

- **A failing memory layer never fails a query.** `onEvent`, `onFailure`, `onTraceStart` and
  `recallOnFailure` each run inside their own `try/catch`; failures are reported to
  `onError(error, operation)` where `operation` is `'start' | 'event' | 'recall' | 'record' | 'feedback'`,
  and a throwing `onError` is itself swallowed. A recall that throws returns `undefined` and the
  repair prompt is unchanged.
- **No hidden calls.** The bridge makes no model or database call; it calls the host methods
  the host gave it and nothing else.
- **Zero-cost when absent.** Without `observability` no trace id is allocated and `traceId` is
  empty; the bridge ignores empty trace ids. Without `recallOnFailure` the pipeline never calls
  the hook and prompt assembly is unchanged. With the bridge wired and an empty store, the
  repair prompt is byte-identical to the baseline.
- **Pre-release safe.** A pinned build is exercised in the CI gate through the host-side fixture
  while the package is unpublished; the npm release removes the linking step and changes no
  fixture code.

### The reach gap between a learned lesson and the hook that can deliver it

`recallOnFailure` keys `reasonCode` to the pipeline's `failureClass`, because the repair turn is
exactly when the pipeline asks memory. That reaches lessons learned from stage failures
(`outcome(false, failureClass)`), whose scope is `{ task, reasonCode }`: a missing field on the
stored rule matches any filter value, so the recall query's `schemaDigest` does not hide them. It
does **not** reach a lesson whose `reasonCode` is a host rating reason outside the ten failure
classes — for example an evaluator's `values` or `column-count`. Such a rule can be active in the
store, but no pipeline failure carries that reason, so no recall ever asks for its scope. A host
that wants those lessons in a prompt must either record the rating under a failure class that will
be recalled, or recall them itself and pass the rendered pack through `PromptOptions.knowledge`.
The fixture now exposes the second route as `bridge.recallForReason(traceId, reason, question)`:
it builds the same scoped query (`reasonCode: reason`, plus `scopeOf` and `schemaDigest`),
returns the rendered block or `undefined`, and applies the same isolation rules as
`recallOnFailure`. The host decides where the block goes in its own repair turn; the P1
confirmatory harness appends it after the verifier's sentence on the memory arm only.

Activation also needs corroboration across traces, not repetitions inside one. Microglia's score
counts the strongest evidence per microglia task, and one trace is one task (`taskId = traceId`)
on the default policy (prior `0.35`, activation `0.6`, `minSupport 0.8`): a negative rule from
`outcome(false, code)` becomes active on the 8th distinct trace and one from a down-rating with a
reason on the 17th. A store that has seen only a handful of failures calls recall, receives an
empty pack and leaves the repair message byte-identical.

## What is measured, and what is not yet

- **Owners' measurement (microglia):** the −3.7pp before-first-answer cost and 0.0pp
  after-failure cost on BIRD Mini-Dev quoted above are microglia's public result, not a new
  nl2charts measurement.
- **This repository's tests:** 11 compatibility tests in `test/fixtures/microglia/connector.test.ts`
  run against the real built microglia package and a real `EmbeddedMemory` store, plus 4
  pipeline-seam tests (generic hooks, no microglia import) assert byte-equality of prompts
  without a pack, recall after failure, schema-digest stability, terminal vs repaired failure
  outcomes and isolation. They prove the wiring and the contract; they make no accuracy claim.
- **Zero-call replay:** `eval/bird/microglia-value.ts` replays a frozen BIRD dev run through the
  real pipeline and bridge against the linked microglia build with a scripted provider. It
  measures the failure census, which rules activate, which packs are delivered and the power
  arithmetic of a live paired dispatch; because the model output is held fixed it cannot and
  does not measure an accuracy lift.
- **P2 diagnostic probe on a real model (round 433):** the 24-question visible-failure slice
  with a zero-call synthetic binding warm-up, ceiling ¥0.25. Control 1/24, memory 3/24
  (onlyControl 1, onlyMemory 3, net wins +2, exact McNemar p = 0.625); 16 repair turns fired
  and 10 delivered a pack. The report is diagnostic only: it shows the connector delivers
  packs into a real repair turn, not that accuracy rises (the 24-question slice is not sized
  for a verdict).
- **P3 fresh-store baseline on full BIRD dev (round 433):** 1,532 scored questions (the same
  two gold queries the official split cannot run are excluded), ceiling ¥10.80. Control
  996/1,532 (65.01%), memory 994/1,532 (64.88%); onlyControl 22, onlyMemory 20, net wins -2
  (-0.13pp), exact McNemar p = 0.878; 24 repair turns, 12 packs delivered; bill ¥7.2103. As
  registered, a fresh store cannot reach the bar (only `binding` crosses the 8-trace threshold
  mid-run, leaving at most 6 recall-eligible cases): the result is consistent with zero, and
  the 42 discordant pairs (2.74%) measure model noise, not a memory effect.
- **P0 train-warmed confirmatory dispatch on full BIRD dev (round 433):** a one-arm warm-up
  on 9,428 train questions (9,801 calls, 373 repairs, 350 packs, bill ¥24.8738) preceded the
  paired dev run on 1,532 scored questions, ceiling ¥43.80. Control 991/1,532 (64.69%),
  memory 1,004/1,532 (65.54%); onlyControl 20, onlyMemory 33, net wins +13 (+0.85pp), exact
  McNemar p = 0.0984; 21 repair turns, 15 packs delivered; total bill ¥32.0794 (dev ¥7.2056).
  The pre-registered bar (>= 16 net wins and p < 0.05) was not reached: 50 of the 53
  discordant pairs had no repair or pack (31 vs 19), and only ids 662 and 901 flipped up on a
  pack while 1432 flipped down, so the result is consistent with sampling noise. `accuracyLift`
  stays `unproven`, default parameters are unchanged, and this guide does not claim an accuracy
  gain.
- **P1 semantic-feedback dispatch on the 512-question stratum (round 434):** the host-side
  verifier (BIRD gold comparison in the harness) filed `rate('down', [values|column-count])`
  for executing wrong answers and made a host-owned repair turn on both arms; the memory arm
  recalled a pack for the host reason with `recallForReason`. Control 95/512 (18.55%), memory
  95/512 (18.55%); onlyControl 27, onlyMemory 27, net wins 0, exact McNemar p = 1.0; 478 repair
  turns per arm, 430 packs delivered on the memory arm, 990 calls per arm; bill ¥4.1548 of the
  ¥5.40 ceiling. The pre-registered bar (>= 20 net wins, p < 0.05) was not reached: the
  recalled packs changed which cases passed without changing the count. `accuracyLift` stays
  `unproven`, default parameters are unchanged, and this guide does not claim an accuracy gain.
- **What remains to be measured:** whether knowledge accumulated by microglia raises nl2charts'
  answer accuracy on a corpus. Both confirmatory tests (P0 callback-only + train warm-up, P1
  semantic feedback) were run and neither cleared its bar; the connector remains opt-in and
  shipped defaults do not route through it. Any further paid arm needs a fresh pre-registration
  and ceiling. Until a confirmatory reading clears its bar this guide claims wiring, isolation
  and timing, not a gain.

## Pre-registered live pairing: targets, slices and cost

A live paired dispatch is the only instrument that can turn `accuracyLift: unproven` into a number.
The zero-call replay fixes the inputs a registration can be written against: 1,532 scored dev
questions (997 pass, 535 fail), 24 of the 535 reaching a pipeline callback (23 repair-time recalls),
512 semantic failures (`values` 437, `column-count` 75) that no callback sees, and the activation
arithmetic of microglia's default policy (8 distinct traces for an outcome rule, 17 for a
down-rating reason). Costs use the measured `deepseek-chat` basis in `eval/spend/per-case.json`
(3,694 prompt / 3,511 cached / 228 completion tokens an ask, run `49772626932`, ¥0.002330 an ask
at the peak upper-bound price row), doubled for the two paired arms plus the repair calls the
treatment arm sends, and the `spend.ts` 1.5x safety multiple in parentheses. Grading is execution
accuracy against BIRD's gold SQL (no judge call), microglia's distill is zero model calls, and
recall packs add under ¥0.01. Every row below is a decision, not a quote.

| target | slice and size | paired asks | cost ¥ (safety) | resolution at 80% power | pre-registered bar |
|---|---|---|---|---|---|
| **P0 confirmatory, callback-only, pre-warmed store** | full dev 1,532, after a one-arm warm-up on BIRD train 9,428 | 3,088 dev (2 × 1,532 + 24 repairs) + 9,428 warm-up | 29.2 (43.8) | at most 23 discordant pairs: MDE 0.90pp < bar | net wins >= 16 (+1.04pp), exact McNemar p < 0.05 |
| **P1 confirmatory, semantic feedback (host-side extension, implemented round 434)** | semantic-failure stratum 512 (`values` 437 + `column-count` 75) | 2,048 max (2 × 512 first answers + up to 2 × 512 host repairs) | 4.8 (ceiling 5.4) | 10% discordant: MDE 3.92pp; 3.7%: 2.58pp | net wins >= 20 (+3.91pp) on the stratum, exact McNemar p < 0.05 |
| **P2 diagnostic mechanism probe (not confirmatory)** | pipeline-visible failure stratum 24 | 71 | 0.17 (0.25) | n/a: no accuracy claim | reports packs delivered and repairs changed, no verdict |
| **P3 full dev, fresh store (must not be registered as confirmatory)** | full dev 1,532 | 3,087 | 7.2 (10.8) | ceiling <= 6 net wins | unreachable: only `binding` (14 cases) passes 8 traces, leaving 6 recall-eligible cases < 16 |

Sub-strata priced the same way: `values` 437 -> ¥2.04 (¥3.06); `column-count` 75 -> ¥0.35 (¥0.52);
BIRD train warm-up alone 9,428 -> ¥21.97 (¥32.96); a 150-question probe -> ¥0.75 (¥1.13).

What makes each target viable or not:

- **P0** is the only deployable path today: the connector in this fixture, the product's existing
  hooks, no host logic beyond storing the microglia directory. The warm-up is what closes the
  activation gap without paying for a second design; its ceiling is still 23 failures, so the
  registration succeeds only if at least 16 of them flip. A fresh-store dispatch cannot reach the
  bar by construction and is listed so it is not accidentally bought.
- **P1** closes the semantic-failure gap in the host, not in a product package: the fixture's
  `createMicrogliaBridge` adds `recallForReason(traceId, reason, question)`, and
  `eval/bird/microglia-live.ts --slice semantic` detects an executing wrong answer, files
  `rate('down', [reason])` with the host reason (`values` or `column-count`), recalls the pack
  for that reason, and runs a host-owned repair turn built from the product's own
  `buildAskMessages` + the provider. Both arms receive the same verifier sentence and repair
  turn; only the memory arm appends the recalled pack after the sentence. In the evaluation
  harness the verifier is the BIRD gold comparison (a perfect semantic detector); a production
  host must supply its own verifier or user feedback at the same seam. Pre-answer recall is
  measured at -3.7pp and is not used. The slice needs no warm-up: the 17-trace activation of a
  down-rated rule is reached inside the stratum itself (`--distill-every 16`, zero model calls).
- **P2** is a cheap wiring check on a real model: it can show that a pack changes a repair, not
  that accuracy rises. It is not a substitute for P0 or P1.

### Running the live pairing

`eval/bird/microglia-live.ts` is the harness behind those numbers. It builds the frozen
`macsql-prompt` arm with `promptFor`/`ARMS` from `eval/bird/run.ts` (so the prompt cannot drift
from the published arm), runs the memory-free arm and the same arm with `maxRepairs: 1` and the
host-side `createMicrogliaBridge`, executes every produced statement against BIRD's SQLite files
through the real oracle, judges with the official tuple rule (no judge call), counts every paid
call through `withCallCounter` and prices the run with the list table in `eval/price.ts`. The
run stops with a non-zero exit as soon as the accumulated bill passes `--ceiling`, so the
ceiling bounds every stage; the pinned 24-question slice (`VISIBLE_FAILURE_IDS`) is fixed in
code, not typed per dispatch.

```bash
# P2 diagnostic probe: 24 visible-failure cases, ceiling ¥0.25, synthetic binding warm-up (0 calls)
pnpm exec tsx eval/bird/microglia-live.ts \
  --data eval/.cache/bird/dev/dev_20240627 --slice probe \
  --out live-out/live-pair.json --oracle eval/bird/oracle.py \
  --database-root eval/.cache/bird/dev/dev_20240627/dev_databases \
  --package ../microglia/packages/microglia --ceiling 0.25
```

- `--slice probe` selects the 24 frozen pipeline-visible failures and runs a synthetic 8-trace
  binding warm-up (scripted provider, zero model calls) so a repair turn can receive a pack; the
  report is diagnostic and carries no accuracy verdict.
- `--slice all` selects the full 1,532-question dev split on a fresh store. It is P3, the
  fresh-store baseline; its report prints the paired counts, exact McNemar p and the bill.
- `--slice semantic` selects the frozen 512-question semantic-failure stratum (P1). A host-side
  oracle verifier files a down-rating for the failure reason and the host makes a repair turn
  on both arms; the memory arm appends the pack recalled with `recallForReason`. Its bar is
  20 net wins and p < 0.05.
- `--store <dir>` keeps the microglia JSONL store across dispatches instead of using a
  temporary directory; `--limit N` takes the first N cases for a smoke run; `--ceiling` is in
  yuan and defaults to 0.25.
- `--warmup train --train <dir>` runs the P0 pre-warm-up before the pairing: it reads
  `train.json` and `train_tables.json` from `<dir>`, builds the schema cards from the tables
  (the arm carries no column notes), executes against an empty in-memory SQLite schema with
  those tables' columns, and makes one memory-arm call per train question so microglia records
  outcomes without scoring them. The report gains a `warmup` block (cases, calls, tokens, bill,
  repairs, packs) and the warm-up bill counts against the same `--ceiling` as the pairing;
  `--train-limit N` takes the first N train questions for a smoke run. On the pinned BIRD
  train split (9,428 questions) the warm-up plus the full dev pairing is the P0 confirmatory
  target with a ¥43.80 ceiling.

The same run is dispatchable from GitHub Actions through `.github/workflows/microglia-live.yml`
(`slice` `probe`, `all` or `semantic`, `warmup` `synthetic` | `none` | `train`, optional
`limit`/`ceiling`/`namespace`/`concurrency`); the `train` warm-up extracts `train.json` and
`train_tables.json` from the public 8.5 GB archive on a cold cache and caches both. The workflow links the
pre-release microglia package at the same pinned commit as the compatibility fixture, fetches
the public dev split, uses the org `DEEPSEEK_API_KEY` secret, and uploads `live-out/live-pair.json`
as an artifact; it never writes a key to a file or a log.

## Where to go next

- [Observability: stage callbacks, failure callbacks and metrics](77-observability-metrics-and-callbacks.md) — the
  event contract the bridge consumes and the metrics collector a host can share.
- [What a failure means](74-what-a-failure-means.md) — the diagnosis and failure class the
  recall is keyed by.
- [Bringing your own backend, and your own host](70-bring-your-own-backend.md) — the other
  host-supplied seams.
- [Your first query](04-first-query.md) — the `guard`/`execute` path observed by the runner.
- [API reference](../USAGE.md#11-configuration-reference) — the connector options table.
- [Glossary](../glossary.md) — `MicrogliaBridge`, `MicrogliaHost`, `RepairFailure`, `TraceStart`.
