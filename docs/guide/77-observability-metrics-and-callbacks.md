# Observability: real-time stage callbacks, failure callbacks and metrics

Every question this library answers passes through named stages: `guard`, `prompt`, `generate`,
`execute`, `classify`, `render`, and — when a turn is needed — `repair`, `retry`, `rewrite` or
`audit`. `ObservabilityOptions` is the single contract that reports those stages while they run,
reports every failed attempt with enough detail to branch on, and feeds a metrics collector without
a second instrumentation path.

Three questions, one event stream:

1. **What is happening right now?** `onEvent` receives each stage's `start` and `end` as they
   happen, nested by `parentSpanId`, so a UI can render progress before an answer exists.
2. **What failed, and did it end the request?** `onFailure` receives every failed stage attempt
   with its `stage`, `failureClass`, `errorCode`, `attempt` and `terminal` flag. A failed attempt a
   repair loop recovered from is reported with `terminal: false`; the failure the caller actually
   saw is `terminal: true`.
3. **What did it cost?** `createMetricsCollector()` folds the same event stream into an immutable
   snapshot: stage durations, LLM calls and tokens by purpose, transport retries and failures by
   class, code and stage.

Observability adds **zero model calls and zero database calls**. Every value it reports is measured
on the path the request was already taking.

> **v2 additions.** The same event stream now also carries `TraceEvent`, `ValidationEvent` and
> `CallbackErrorEvent` records, W3C `traceparent`/`tracestate` propagation, host `dimensions`,
> opt-in structured `LogRecord`s and a grouped metrics snapshot. `createMetricsCollector()` accepts
> `{ dimensionKeys, maxGroups }` and reports validation, callback and overflow counters. For the
> OpenTelemetry adapter, host dimensions and log policy see
> [guide 81](81-observability-otel-and-dimensions.md); for `PipelineCallbacks`, the 24 node names
> and the two prompt seams see [guide 82](82-pipeline-node-callbacks.md).

## Turning it on

The same `?observability` option exists on every surface that can make a model or engine call:

| Surface | Option | Stages it reports |
|---|---|---|
| `createRunner` | `RunnerConfig.observability` | `guard`, `execute` (including `stream`) |
| `createPipeline` | `PipelineOptions.observability` | `prompt`, `interpret`, `plan`, `generate`, `repair`, `guard`, `execute`, `audit`, `ground`, `rewrite`, `retry` |
| `createGraphAsk` | `GraphAskOptions.observability` | `validate`, `plan`, `execute`, `rewrite`, `classify`, `render`, `retry` (with nested `plan` and `execute`) |
| `createGraphLlmGenerator` | `GraphLlmOptions.observability` | `generate`, `repair`, `rewrite` |
| `createHttpProvider` | `HttpProviderOptions.observability` | one `transport` event per HTTP attempt |
| MCP `ask_question` | `AskOptions.observability` | forwarded into the pipeline built for each question |
| MCP graph tools | `GraphToolOptions.observability` | forwarded to both `createGraphAsk` and `createGraphLlmGenerator` |

Absent means no observer is allocated and the request path is unchanged. Existing `onSpan` on the
runner keeps working exactly as before; `observability` is additive.

```ts
import { createRunner } from '@agentix-e/nl2charts-core';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import type { ObservabilityOptions } from '@agentix-e/nl2charts-spec';

const engine = await createDuckDbEngine();
const runner = createRunner({
  engine,
  observability: {
    onEvent: (event) => console.log(event.kind, event.traceId),
    onFailure: (failure) => console.error(failure.stage, failure.failureClass, failure.terminal),
  },
});

await runner.sql('select 1 as answer');
```

## The event contract

`onEvent` receives a closed union of event shapes. The original three — `StageEvent`,
`LlmCallEvent` and `TransportEvent` — are described here; `TraceEvent`, `ValidationEvent` and
`CallbackErrorEvent` are documented in guide 81. Every event carries `traceId`, `spanId` and
epoch-millisecond timing; attributes live under `attrs` and use the `nl2charts.` prefix.

### `StageEvent` — a stage started or ended

```ts
type StageEvent = {
  kind: 'stage';
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  stage: ExecutionStage;
  phase: 'start' | 'end';
  startMs: number;
  endMs?: number;        // on 'end' only
  durationMs?: number;   // on 'end' only
  status?: 'ok' | 'error' | 'skipped';
  errorCode?: ErrorCode;
  failureClass?: FailureClass;
  terminal?: boolean;    // whether a failed end ended the whole operation; absent means true
  attempt?: number;
  attrs?: Record<string, string | number | boolean | null>;
};
```

A stage that runs emits two events — `start`, then `end`. `end` defaults to `status: 'ok'` when no
result is given. Attributes supplied on `start` and `end` are merged, with the `end` side winning.

### `LlmCallEvent` — one logical provider call

```ts
type LlmCallEvent = {
  kind: 'llm';
  stage: ExecutionStage;   // the stage that owns the call
  purpose?: string;        // 'generate' | 'repair' | 'retry' | 'plan' | 'interpret' | 'audit' | ...
  provider: string;
  model: string;
  status: 'ok' | 'error';
  durationMs: number;
  chars: number;           // characters sent in the request messages
  images: number;
  usage?: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number; reasoningTokens?: number };
  finishReason?: string;
  errorCode?: ErrorCode;
  attempt?: number;
};
```

`chars` and `images` are counted from the request that was actually sent. `usage` is copied only
when the provider reported it: an absent `usage` is an unmeasured call, never zero tokens, and the
collector counts it under `llm.unbilled`.

### `TransportEvent` — one HTTP attempt

```ts
type TransportEvent = {
  kind: 'transport';
  attempt: number;
  maxAttempts: number;
  status: 'ok' | 'error';
  httpStatus?: number;
  errorCode?: ErrorCode;
  retrying?: boolean;      // whether this attempt scheduled another one
  terminal?: boolean;      // whether this attempt ended the logical call
  attrs?: Record<string, string | number | boolean | null>;
};
```

The HTTP provider has no pipeline span, so transport events carry their own `traceId`; the
logical call that succeeded or failed is the owning stage's `llm` event. A `transport` event with
`attrs['nl2charts.transport.timedOut']` marks an attempt cut by the per-attempt deadline.

## The closed vocabularies

`EXECUTION_STAGES` is the complete stage vocabulary (15 values):

`validate`, `prompt`, `interpret`, `plan`, `generate`, `guard`, `execute`, `repair`, `rewrite`,
`ground`, `audit`, `retry`, `classify`, `render`, `transport`.

`FAILURE_CLASSES` is the shared diagnostic taxonomy (10 values):

| Class | Typical cause | Where it appears |
|---|---|---|
| `guard` | statement refused by the lexical guard or aggregate check | `guard` stage |
| `syntax` | engine parse error | `execute` stage |
| `binding` | unknown table or column | `execute` stage |
| `ambiguity` | ambiguous identifier or meaning | `execute` / diagnosis |
| `type` | incompatible types | `execute` stage |
| `grouping` | aggregate/grouping violation | `execute` stage |
| `permission` | authorization failure | `execute` stage |
| `timeout` | query deadline or caller abort | `execute` stage (`NL2C_E_TIMEOUT`) |
| `shape` | the reply was prose, truncated, or had no statement | `guard` stage |
| `unknown` | an unexpected failure with no finer class | any stage |

`failureClass` is the diagnosis the repair loop acted on; `errorCode` is the contract code from
`ERROR_CODES`. They answer different questions: `failureClass` says *why* an attempt failed (and
therefore which repair can help), while `errorCode` says *what the caller receives* when the
operation stops.

## Reading the failure callback

`onFailure` is derived from every `StageEvent` whose `phase` is `'end'` and `status` is `'error'`.
Its shape is a `FailureEvent`:

```ts
type FailureEvent = {
  kind: 'stage';
  stage: ExecutionStage;
  errorCode?: ErrorCode;
  failureClass?: FailureClass;
  terminal: boolean;
  attempt?: number;
  durationMs: number;
  attrs?: Record<string, string | number | boolean | null>;
};
```

The `terminal` field is the one that separates a working repair loop from an outage:

- **`terminal: false`** — this attempt failed, but a bounded retry or repair turn handled it. The
  request may still succeed. For example, a model wrote `DROP TABLE orders`, the `guard` stage
  rejected it, the pipeline appended the diagnosis and asked again; or a probe execution inside an
  `execute` stage threw and the empty-result retry kept the original statement.
- **`terminal: true`** — this failure ended the operation. The caller sees this error, or receives a
  refusal carrying its code.

A pipeline with `maxRepairs: 3` that rejects two statements and succeeds on the third reports two
`terminal: false` failures and no terminal failure. The same pipeline with `maxRepairs: 0` reports
one `terminal: true` failure on the `guard` stage with `NL2C_E_GUARD_REJECTED`.

Routing by class is a plain switch over a closed union:

```ts
import { createPipeline } from '@agentix-e/nl2charts-ai';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import type { FailureEvent, ObservabilityOptions } from '@agentix-e/nl2charts-spec';

declare const provider: LlmProvider;

const routeFailure = (failure: FailureEvent): void => {
  if (!failure.terminal) return; // the pipeline already spent a repair turn on it
  switch (failure.failureClass) {
    case 'guard':
      console.warn('statement refused', failure.errorCode, failure.attrs);
      break;
    case 'binding':
    case 'syntax':
      console.warn('engine rejected the statement', failure.errorCode);
      break;
    case 'timeout':
      console.warn('query timed out', failure.attrs);
      break;
    default:
      console.warn('llm pipeline failed', failure.stage, failure.errorCode);
  }
};

const observability: ObservabilityOptions = {
  onEvent: (event) => {
    if (event.kind === 'llm' && event.status === 'error') {
      console.warn('provider call failed', event.provider, event.errorCode);
    }
  },
  onFailure: routeFailure,
};

const pipeline = createPipeline({
  provider,
  observability,
  // ...
});
```

### Nested attempts and retries

Each retry turn is its own span, and its children carry `parentSpanId`:

```text
plan:start
  generate:start ... generate:end (ok)
plan:end (ok)
execute:start ... execute:end (error, terminal: false)     # first statement refused by engine
retry:start   ('nl2charts.retry.kind': 'failure')
  plan:start (attempt 2) ... generate:end ... plan:end
  execute:start ('nl2charts.retry': true) ... execute:end (ok)
  classify:start ... classify:end (ok)
  render:start ... render:end (ok)
retry:end (ok, 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': true)
```

A failed attempt that will be retried is emitted with `terminal: false` so a dashboard counting
*terminal* failures never counts the attempt that was repaired. Whether the retry turn recovered is
recorded on its own `retry` span: `nl2charts.retry.recovered: true` when the operation succeeded,
and an unrecovered graph-asker retry ends that span as a terminal error carrying the refusal code.
Failures inside the retried turn stay `terminal: false`; the retry span carries the outcome.

## Collecting metrics

`createMetricsCollector()` turns the same stream into counters and durations. It is passive: it has
no timers, no background work and no global state. Pass `{ dimensionKeys: ['app.tenant'], maxGroups: 64 }`
to keep bounded per-dimension groups; overflow is counted rather than allocating new groups, and the
snapshot adds `validation`, `callbacks`, `groups` and `overflowEvents` beside the fields below.

```ts
import { createMetricsCollector } from '@agentix-e/nl2charts-spec';
import { createPipeline } from '@agentix-e/nl2charts-ai';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';

declare const provider: LlmProvider;

const collector = createMetricsCollector();
const pipeline = createPipeline({
  provider,
  observability: {
    onEvent: collector.onEvent,
  },
});

// ... ask questions ...

const snapshot = collector.snapshot();
console.log(snapshot.events, snapshot.traces);
console.log(snapshot.stages.execute); // { started, ok, failed, skipped, totalMs, maxMs }
console.log(snapshot.llm.byPurpose.generate); // { calls, errors, totalMs, promptTokens, ... }
console.log(snapshot.transport.retries); // HTTP attempts that scheduled another attempt
console.log(snapshot.failures.byClass); // { guard: 2, binding: 1, ... }

collector.reset(); // start a fresh window; snapshots already taken are unaffected
```

`snapshot()` returns a fresh deep copy of the counters: mutating the returned object does not
change the collector. `reset()` rebuilds all counters and records a new `startedAt`; snapshots
already returned are unaffected.

### `ExecutionMetrics` fields

| Field | Meaning |
|---|---|
| `events` | total events folded into this snapshot |
| `startedAt`, `updatedAt` | epoch ms of creation/reset and of the last event |
| `traces` | count of distinct `traceId` values seen |
| `stages.<stage>` | `{ started, ok, failed, skipped, totalMs, maxMs }` for all 15 stages (zero-filled) |
| `llm.calls`, `llm.errors` | logical LLM calls and how many ended with `status: 'error'` |
| `llm.unbilled` | successful calls whose provider reported no usage block |
| `llm.totalMs` | summed LLM call wall time |
| `llm.promptTokens`, `completionTokens`, `cachedPromptTokens`, `reasoningTokens` | summed reported usage |
| `llm.byPurpose.<purpose>` | the same call/error/latency/token fields per `purpose` (`'unlabelled'` when absent) |
| `transport.attempts`, `transport.errors` | HTTP attempts and failed attempts |
| `transport.retries` | attempts with `retrying: true` |
| `transport.httpStatuses` | counts keyed by HTTP status string (`"429"`, `"200"`, …) |
| `failures.total`, `failures.terminal` | failed stages, and how many ended the operation |
| `failures.byClass`, `byCode`, `byStage` | failed stage counts grouped by class, error code and stage |

Two ways to combine the collector with your own handler:

```ts
import { createMetricsCollector } from '@agentix-e/nl2charts-spec';
import type { ObservabilityOptions } from '@agentix-e/nl2charts-spec';

const collector = createMetricsCollector();
const observability: ObservabilityOptions = {
  onEvent: (event) => {
    collector.onEvent(event);
    console.log(event.kind, event.kind === 'stage' ? event.stage : event.spanId);
  },
  onFailure: (failure) => console.warn('terminal?', failure.terminal),
};
```

Register the collector once per server or per test and reuse it across requests. Each call to
`createPipeline().ask()`, `createRunner().sql()` or `createGraphAsk().ask()` opens its own `traceId`
and its own span tree, so a shared collector aggregates across requests while `traces` tells you how
many separate operations contributed. If a provider shares the same callbacks object with a caller,
remember that transport events come from the provider's own trace while the owning stage's `llm`
event belongs to the caller's trace.

## Per-surface stage maps

### Runner

`runner.sql()` and `runner.stream()` emit:

- `guard` — the lexical guard runs before the engine sees the statement. A rejection ends the
  `guard` stage with `status: 'error'`, `errorCode: 'NL2C_E_GUARD_REJECTED'`, `failureClass: 'guard'`,
  `terminal: true`, and `attrs` carrying `nl2charts.guard.reason` and `nl2charts.guard.detail`.
- `execute` — the engine call (or the streaming loop). Success records `nl2charts.rows` and
  `nl2charts.truncated`; `stream` adds `nl2charts.streaming: true` and records rows emitted so far on
  a failure. An engine error is `failureClass: 'unknown'`; a timeout or abort is
  `failureClass: 'timeout'` with `NL2C_E_TIMEOUT`, and `attrs['nl2charts.aborted']` is `true`.

If the engine has no `stream()`, `runner.stream()` delegates to the same `guard` and `execute`
stages as `runner.sql()` and yields one batch.

### SQL pipeline

`createPipeline().ask()` emits, in order:

- `interpret` (only with `interpret: true`) with `nl2charts.interpret.found`;
- `plan` (only with `plan: true`) with `nl2charts.plan.found`; uses `planProvider` when supplied;
- `prompt` with `nl2charts.linking` and `nl2charts.schema.tables`, ended with `nl2charts.linked`;
- per turn, `generate` on the first turn and `repair` on later turns, with `attempt` and
  `attrs['nl2charts.reply.chars']`/`'nl2charts.reply.finish'`; the owning `llm` event carries
  `purpose: 'generate' | 'retry'` and the same `attempt`;
- `guard` with `nl2charts.guard: 'accepted'` or a failed end. A rejected statement records the
  diagnosis on the failure and, when the repair budget is exhausted, ends `terminal: true` with
  `NL2C_E_GUARD_REJECTED` (for `guard`/`permission`) or `NL2C_E_ENGINE_FAILED`. A non-numeric
  aggregate refusal adds `nl2charts.guard.reason: 'non-numeric-aggregate'` with function and column;
- `audit` (only with `audit: 'conditions'`) with `nl2charts.audit.named` and
  `nl2charts.audit.rewritten`;
- `ground` (only with a `readColumnValues` reader) with `nl2charts.ground.substitutions` and
  `nl2charts.ground.refused`;
- `rewrite` with `nl2charts.rewrite: 'cap-strip' | 'null-order'` and
  `nl2charts.rewrite.fired: true` when the corresponding deterministic rewrite edits the statement;
- `execute` (only when `options.execute` is supplied) with `nl2charts.rows.measured` and
  `nl2charts.rows`, or a diagnosis on failure;
- `retry` (only when `emptyRetry` is configured and `execute` reports zero rows) with
  `nl2charts.retry.mode`, `nl2charts.retry.fired` and `nl2charts.retry.recovered`, plus a nested
  `guard`/`execute` probe under the retry span.

`recordFailure` semantics: an attempt is `terminal` when `attempts > maxRepairs`. Non-terminal
attempts append the model reply and the diagnosis feedback to the transcript and continue; terminal
attempts end the stage with the exhausted code and throw the contract error.

### Graph asker and generator

`createGraphAsk().ask()` stages:

- `validate` — port selection and port-shape contract checks. Refusals end with
  `NL2C_E_INVALID_INPUT` or `NL2C_E_CONTRACT_VIOLATION` and `terminal: true`;
- `plan` — strategy (`llm-first`/`rules-first`) and generation. `nl2charts.generation.source` and
  `nl2charts.rewrites` describe the chosen plan; failures map to `NL2C_E_UNSUPPORTED_QUESTION`,
  `NL2C_E_LLM_UNAVAILABLE` or `NL2C_E_INVALID_INPUT`;
- `execute` — the engine call, with `nl2charts.mechanism` (`initial`, `arrow-probe`,
  `vocabulary-repair`). Nested probes are children of their `rewrite` span; retry turns carry
  `nl2charts.retry: true`;
- `rewrite` — deterministic arrow-probe and vocabulary repairs with
  `nl2charts.rewrite.adopted` (`true`/`false`); a declined or failed probe still ends the rewrite
  stage as `ok` with `adopted: false`;
- `classify` — envelope classification. `EMPTY` ends as an error with `NL2C_E_EMPTY_RESULT` and
  `nl2charts.kind: 'EMPTY'`; a malformed envelope ends with `NL2C_E_CONTRACT_VIOLATION`; usable
  envelopes end `ok` with `nl2charts.kind`, `nl2charts.classify.rule` and `nl2charts.rows`;
- `render` — text/image rendering, `attrs['nl2charts.kind']`, and `nl2charts.image: true` when an
  image was drawn;
- `retry` — one bounded second turn for an empty result (`kind: 'empty'`) or an engine failure
  (`kind: 'failure'`), with nested `plan` (attempt 2) and the retried `execute`/`classify`/`render`
  spans. The retry span ends `ok` with `nl2charts.retry.fired`/`'nl2charts.retry.recovered'`, or as
  a terminal error carrying the refusal's code when the retry did not recover.

`createGraphLlmGenerator().plan()` emits `generate` for the first call and `repair` for a follow-up
call, each with its `llm` event (`purpose: 'plan' | 'retry'`, `attempt` 2 for the follow-up), and a
`rewrite` stage with `nl2charts.rewrites` (comma-separated names in execution order) when a
deterministic clause rewrite edited the statement. A provider outage ends the turn with
`NL2C_E_LLM_UNAVAILABLE`.

### MCP forwarders

MCP tools do not invent a new stage vocabulary; they forward the callbacks:

```ts
import { createRunner } from '@agentix-e/nl2charts-core';
import { createMcpServer } from '@agentix-e/nl2charts-mcp';
import type { RunnerConfig } from '@agentix-e/nl2charts-core';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import type { ObservabilityOptions } from '@agentix-e/nl2charts-spec';

declare const runner: ReturnType<typeof createRunner>;
declare const provider: LlmProvider;
declare const observability: ObservabilityOptions;

const server = createMcpServer({
  // The runner reports the SQL its tools execute directly (`run_sql`, `query_metric`).
  runner,
  ask: {
    provider,
    // Forwarded into the pipeline `ask_question` builds for each question.
    observability,
  },
  graph: {
    ports: [],
    provider,
    // Forwarded to both the graph asker and its LLM generator.
    observability,
  },
});
```

Pass the same callbacks to `createRunner({ observability })` as well when you want the runner's own
`guard`/`execute` stages; `ask_question` forwards only to its pipeline, and the pipeline's `llm`
events already cover the provider calls. A deployment that wants one event stream for everything —
runner, pipeline, graph asker and provider transport — passes the same callbacks object to each
construction site and shares one `MetricsCollector`.

## Operational guarantees

- **Callbacks never break a query.** Each handler invocation for `onEvent` and `onFailure` is
  isolated in its own `try/catch`. A throwing exporter is swallowed; the query's result or error is
  unchanged.
- **No sensitive payloads.** Events carry counts, durations, codes, classes, reasons and
  deterministic rewrite names. They do not carry prompts, model replies, SQL text or row values.
  Attribute values are scalars so an event serialises to JSON unchanged; include your own values
  through a custom observation only if you intend to export them.
- **No hidden calls.** Observability does not write to the database and does not call a model. A
  provider's `transport` events describe attempts the provider was already making.
- **Bounded and explicit.** `attempt` numbers, `retrying`/`terminal` flags and `parentSpanId` links
  are set by the same code that performs the retry, so a listener never has to infer whether a
  failure was recovered from timing or ordering.
- **Compatible with `onSpan`.** `RunnerConfig.onSpan` continues to receive `SpanEvent` as before;
  a runner can pass both options during migration.

## Building custom spans

For a host that runs its own stage around library calls, `createObserver` exposes the same event
machinery used internally:

```ts
import { createObserver } from '@agentix-e/nl2charts-spec';
import type { ObservabilityOptions } from '@agentix-e/nl2charts-spec';

const record = (event: unknown): void => console.log(event);
const observability: ObservabilityOptions = {
  onEvent: record,
  onFailure: (failure) => console.warn(failure.stage, failure.failureClass),
};

const observer = createObserver(observability);
const outer = observer.start('plan', { 'host.batch': 3 });
const inner = outer.start('generate', { 'host.attempt': 1 }, { attempt: 1 });
inner.llm({
  purpose: 'generate',
  provider: 'your-provider',
  model: 'your-model',
  status: 'ok',
  startMs: Date.now(),
  endMs: Date.now(),
  chars: 120,
  images: 0,
});
inner.end({ status: 'ok' });
outer.end({ status: 'ok' });
```

`createObserver()` with no handlers (or with an object that has neither `onEvent` nor `onFailure`)
returns a shared no-op observer that allocates nothing.

## Where to go next

- [Your first query](04-first-query.md) — the `guard`/`execute` path observed by the runner.
- [Production checklist](07-production.md) — wiring an exporter without failing requests.
- [Observability with OpenTelemetry](81-observability-otel-and-dimensions.md) — the `@agentix-e/nl2charts-otel` adapter, dimensions and logs.
- [Pipeline node callbacks](82-pipeline-node-callbacks.md) — node hooks, observe versus intervention and the prompt seams.
- [What a failure means](74-what-a-failure-means.md) — how `failureClass` relates to `ERROR_CODES`.
- [The host-side memory connector fixture](78-microglia-connector.md) — how a host turns this
  event stream into a memory flywheel's task/run lifecycle and recalls only after a failed attempt.
- [API reference](../USAGE.md#11-configuration-reference) — configuration table entries.
- [Glossary](../glossary.md) — `StageEvent`, `LlmCallEvent`, `TransportEvent`, `FailureEvent`,
  `MetricsCollector`.
