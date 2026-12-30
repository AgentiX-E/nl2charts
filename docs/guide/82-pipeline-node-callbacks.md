# Pipeline node callbacks and the two prompt seams

`ObservabilityOptions` tells a host what already happened. `PipelineCallbacks` lets the same host
react to named pipeline nodes as they start and end, inject quoted prompt blocks before
generation, and supply a recalled hint before a repair turn — without letting any callback edit
SQL, a guard verdict, a result row or a semantic model.

The contract lives in `@agentix-e/nl2charts-spec` (`callbacks.ts`) and every surface builds its
runtime through the same `createCallbackRuntime` dispatcher, so node names, payload bounds,
isolation and timeouts are identical across `createPipeline`, the conversation layer, graph
surfaces, MCP tools, `validateModel` and `compileChart`.

## 1. Two planes, one rule each

- **Observation** (`trace`, `observe`) runs synchronously at the moment an event happens and is
  isolated: a throwing callback becomes a `CallbackErrorEvent` and never changes the result.
- **Intervention** (`prompt.augment`, `repair.hint`) is awaited at two narrow seams and bounded by
  a timeout (`timeoutMs`, default `2000` ms; `0` disables the library timer). An empty, invalid,
  throwing or late answer is treated as no answer, so a prompt built with a silent callback is
  byte-identical to one built without it.

There is no callback channel for SQL, results, guards or models: the runtime simply does not
accept a value there. Recalled text can only be prompt knowledge.

## 2. Passing callbacks

```ts
import { createPipeline } from '@agentix-e/nl2charts-ai';
import type { PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';

declare const provider: LlmProvider;

const callbacks: PipelineCallbacks = {
  trace: {
    start: (ctx) => console.log('start', ctx.traceId, ctx.surface, ctx.dimensions),
    end: (ctx) => console.log('end', ctx.traceId, ctx.status, ctx.durationMs),
  },
  observe: {
    node: {
      generate: [
        (ctx, phase) => {
          if (phase === 'end') console.log('generate', ctx.status, ctx.durationMs, ctx.payload.sql);
        },
      ],
      execute: [(ctx, phase) => phase === 'end' && console.log('rows', ctx.payload.rowCount)],
    },
    validation: (event) => {
      if (!event.ok) console.log('invalid', event.validator, event.target, event.reason);
    },
    result: (ctx) => console.log('accepted', ctx.traceId, ctx.sql, ctx.attempts),
    error: (ctx) => console.log('failed', ctx.traceId, ctx.status, ctx.errorCode),
    callbackError: (event) => console.log('callback failed', event.hook, event.errorName),
  },
  repair: {
    hint: async (ctx) => {
      if (ctx.failureClass !== 'binding') return undefined;
      return 'The column does not exist in the schema above.';
    },
  },
  timeoutMs: 250,
};

const pipeline = createPipeline({ provider, callbacks });
```

Per-request `dimensions` and `traceparent` are still passed on the request, exactly as with
`observability`:

```ts
await pipeline.ask({
  question: 'How many orders by region?',
  schema,
  dimensions: { 'app.tenant': 'acme' },
  traceparent: '00-<32 hex traceId>-<16 hex spanId>-01',
});
```

`onTraceStart` and `recallOnFailure` keep working for compatibility. When both a legacy hook and
its callback replacement are configured both are invoked; a legacy recall result and a
`repair.hint` result are joined in order, and an empty side contributes no bytes.

## 3. Node vocabulary and payloads

There are 24 closed node names:

`request`, `validate`, `interpret`, `plan`, `prompt`, `generate`, `guard`, `execute`, `diagnose`,
`repair`, `rewrite`, `ground`, `audit`, `retry`, `classify`, `render`, `semantic.compile`,
`semantic.lint`, `chart.recommend`, `chart.lint`, `chart.render`, `provider.call`, `tool.call`,
`conversation.resolve`.

A hook receives `(ctx, phase)` where `phase` is `'start'` or `'end'`. Every context carries
`node`, `surface`, `traceId`, `spanId`, optional `parentSpanId` and `attempt`, `startedAt`, and
sanitised `dimensions`; an end context adds `endedAt`, `durationMs`, `status`
(`'ok' | 'error' | 'skipped'`) and optional `errorCode` and `failureClass`. `ctx.payload` is a
bounded, frozen, read-only view of the node's facts: SQL text where the node produces one, but
never a full prompt, a result row, a credential or a recovered pack body. Payload shapes are
declared per node in `PipelineNodePayloadMap`.

A node with no hooks costs no allocation: `startNode` returns a shared no-op scope, and a request
with no callbacks and no observability handlers uses a shared no-op runtime whose trace id is
empty.

## 4. Lifecycle callbacks

| Callback | When it fires | Context |
|---|---|---|
| `trace.start` | once, before the first node | `traceId`, `spanId`, `surface`, `startMs`, optional `question`, `schemaDigest`, `parentSpanId`, `dimensions`, `attrs` |
| `trace.end` | once, when the request finishes (success or failure) | the start context plus `endMs`, `durationMs`, `status` (`ok`, `error`, `refused` or `aborted`) and optional `errorCode`/`failureClass` |
| `observe.result` | after a successful trace end, immediately before the result returns | `traceId`, `spanId`, `surface`, `durationMs`, `sql`, optional `rowCount`, `columns`, `attempts`, `question`, `dimensions` |
| `observe.error` | after a non-`ok` trace end | the result-identifying fields plus `status`, optional `errorCode`, `failureClass` |
| `observe.validation` | for every validation event (`llm.reply_shape`, `sql.guard`, `semantic.model`, `chart.ir`, …) | the `ValidationEvent` |
| `observe.callbackError` | when any hook throws, times out, aborts or returns an invalid value | the `CallbackErrorEvent` |

`observe.result` runs with the same isolation rule as the rest of the observation plane; a
host-side archive that fails does not fail the query. The pipeline still returns `AskResult.traceId`
when callbacks are configured, so a host that prefers explicit archiving can keep using it.

## 5. The two intervention seams

`prompt.augment(ctx)` is called once before the generation prompt is built. It may return
`{ blocks: PromptBlock[], source? }`; each block has a non-empty `heading` and `text` and an
optional `placement` (`'before-question'`, `'after-diagnostics'` or `'repair'`). The block renders
through `renderPromptBlock` as a level-two heading followed by `> ` quoted lines, identical in
shape to the existing recalled-knowledge block. An empty block list, an all-empty heading/text or
a `suppress`-style no-op returns `undefined` and adds no heading or blank line.

`repair.hint(ctx)` is called before a repair turn is assembled. It may return a string or
`{ block: PromptBlock }`; the rendered block is appended after the diagnosis. `ctx` carries the
failure class, optional error code, diagnosis, attempt, schema digest, question and dimensions.
An empty string, whitespace, an invalid object or a timeout contributes no bytes.

`validateResults` (default `true`) rejects an invalid interceptor return whole; with `false`, an
invalid block is dropped and valid siblings survive. A rejected return reports
`CallbackErrorEvent` with `hook` set to the seam name and `errorCode: 'NL2C_E_CONTRACT_VIOLATION'`.

## 6. Error isolation and timeouts

A sync observation hook that throws is caught and reported as `CallbackErrorEvent` with the
hook name (`trace.start`, `node.generate.start`, `observe.result`, …) and the error's constructor
name; the query continues. An async interceptor that rejects reports its error, a timeout reports
`timeout: true` with `errorName: 'TimeoutError'`, and an aborted signal reports `AbortError`.
None of these escape into the query. An `observe.callbackError` handler that itself throws is
ignored rather than reported recursively.

## 7. Where callbacks are accepted

Callbacks are accepted on `createPipeline`, `createConversation`, `createGraphAsk`,
`createGraphLlmGenerator`, `createHttpProvider` (LLM calls and transport attempts),
`compileQuery` (optional observability on the compile options), `validateModel`,
`compileChart` and the MCP tool options. The runner accepts the same callback contract alongside
its telemetry options. Synchronous surfaces (`compileQuery`, `validateModel`, `compileChart`)
use only the observation plane; only the pipeline and conversation seams await intervention.

## 8. Building a runtime directly

A host that owns its own loop can use the same dispatcher:

```ts
import { createCallbackRuntime } from '@agentix-e/nl2charts-spec';

const runtime = createCallbackRuntime({
  callbacks: { trace: { start: () => undefined } },
  dimensions: { 'app.tenant': 'acme' },
});
const trace = runtime.startTrace('ask', { question: 'How many orders?' });
const node = runtime.startNode('generate', { attempt: 1, model: 'demo' });
node.end({ payload: { ok: true }, status: 'ok' });
runtime.finishTrace(trace, { status: 'ok', sql: 'select 1' });
```

`createCallbackRuntime` returns a shared no-op runtime when no callbacks and no observability
handlers are configured, so an unconfigured hot path allocates nothing.

## Where to go next

- [Observability: stage callbacks, failure callbacks and metrics](77-observability-metrics-and-callbacks.md)
- [Observability with OpenTelemetry](81-observability-otel-and-dimensions.md)
- [The host-side memory connector fixture](78-microglia-connector.md) — a fixture driving its
  task/attempt lifecycle through these callbacks.
