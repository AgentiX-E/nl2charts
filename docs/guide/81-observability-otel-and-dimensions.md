# Observability with OpenTelemetry: traces, metrics, logs and host dimensions

The telemetry contract in `@agentix-e/nl2charts-spec` describes what happened; the optional
`@agentix-e/nl2charts-otel` package translates those events into OpenTelemetry signals for a host
that already owns an OpenTelemetry pipeline. The package uses only the `@opentelemetry/api`
facade: it bundles no SDK, installs no global provider, and never shuts down or flushes the
host's providers.

```bash
npm install @agentix-e/nl2charts-otel @opentelemetry/api
```

`@opentelemetry/api` is a required peer — the adapter imports it at module load — while
`@opentelemetry/api-logs` is optional and never imported at runtime. Without an SDK every call degrades to the API's no-op implementation, so the
adapter is safe in a browser bundle and in a process that never configured telemetry.

## 1. Wiring it in

```ts
import { createOtelTelemetry } from '@agentix-e/nl2charts-otel';
import { createPipeline } from '@agentix-e/nl2charts-ai';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';

declare const provider: LlmProvider;

const telemetry = createOtelTelemetry({
  dimensions: { 'app.tenant': 'acme', 'app.region': 'eu' },
  logs: 'error',
  content: 'redacted',
  redact: (text) => text.replace(/\d{4}-\d{4}-\d{4}-\d{4}/g, '[card]'),
});

const pipeline = createPipeline({
  provider,
  observability: telemetry.observability,
});

// ... ask questions ...

await telemetry.shutdown(); // adapter-local; the host's providers stay open
```

Pass `{ tracer, meter, logger }` to route each signal to a provider you already own. When omitted
the adapter resolves the global API provider for the configured scope (default
`@agentix-e/nl2charts-otel`, version `1.1.1`). `scope` overrides that name and version.

Combine the adapter with the host's own handlers without losing either side:

```ts
import { combineObservability, createOtelTelemetry } from '@agentix-e/nl2charts-otel';
import type { ObservabilityOptions } from '@agentix-e/nl2charts-spec';

const telemetry = createOtelTelemetry({ logs: 'warn' });
const host: ObservabilityOptions = {
  onEvent: (event) => console.log(event.kind),
  onLog: (record) => console.log(record.event),
  logLevel: 'warn',
};

const observability = combineObservability(telemetry.observability, host);
```

`combineObservability(a, b)` calls both sides in order and isolates each handler, so a throwing
host handler cannot suppress the adapter or the query. Log records are gated per side by that
side's own level; the combined `logLevel` is the more verbose active level so the observer does
not pre-filter records one side still wants. Later dimensions and `limits` fields override
earlier ones.

## 2. Traces

Every span uses absolute wall-clock timestamps from the event stream (`startTime: new Date(startMs)`
and `span.end(new Date(endMs))`), so an asynchronous exporter receives the real duration of the
stage even when a batch flush happens later.

| Event | Exported span | Kind | Parent |
|---|---|---|---|
| `trace` start/end | root `nl2charts.<surface>` | `INTERNAL` by default; override with `spanKind[surface]` (for example `SERVER` for `sql`) | inbound `traceparent` when supplied |
| `stage` start/end | `nl2charts.stage.<stage>` | `INTERNAL` | the root span, or the `stage` `parentSpanId` when present |
| `llm` record | `nl2charts.llm.<purpose ?? 'call'>` | `CLIENT` | the owning stage span |
| `transport` record | `nl2charts.transport` | `CLIENT` | the owning LLM or stage span |
| `validation` | an `addEvent('validation', ...)` on the owning span | — | — |

A root span carries `nl2charts.surface`, `nl2charts.trace.id`, `nl2charts.span.id`,
`nl2charts.version`, host dimensions and `error.type` on failure. A stage span adds
`nl2charts.stage`, status and failure fields; an `execute` stage adds `db.system` and
`db.operation.name` when the engine or dialect is known; an LLM span uses the GenAI semantic
conventions (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.operation.name`,
`gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`,
`gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.reasoning_tokens`,
`gen_ai.response.finish_reasons`); a transport span uses HTTP conventions
(`http.request.method`, `server.address`, `http.response.status_code`,
`http.request.resend_count`). Failed spans set `SpanStatusCode.ERROR` and `error.type`. SQL text,
result rows and prompt content never reach a span attribute.

### Trace identity

The exported span's **trace id is always the library trace id**, including under an inbound
`traceparent`. The OpenTelemetry API does not allow an adapter to choose the **span id** an SDK
exports — the SDK's id generator owns it. The adapter therefore records the library's span id as
the `nl2charts.span.id` attribute and uses it as the span id on correlated log records; a host
that joins spans back to nl2charts events joins on `trace.id` and `nl2charts.span.id`.

Inbound W3C context is propagated through normal query options (`traceparent`/`tracestate` on
requests and `observability.traceContext`), and an unsampled inbound context with a host sampler
that drops spans still leaves metrics counting.

## 3. Metrics

Metric recording is independent of trace sampling: a sampler that drops a span never hides the
matching request, stage, validation or token counters. Instrument names, kinds and units:

| Instrument | Kind | Unit | Notes |
|---|---|---|---|
| `nl2charts.requests` | Counter | `{request}` | attributes include `surface`, `status` and filtered host dimensions |
| `nl2charts.request.duration` | Histogram | `ms` | request wall time |
| `nl2charts.stage.duration` | Histogram | `ms` | per stage, status and optional failure class |
| `nl2charts.stage.failures` | Counter | `{failure}` | failed stages with class, code and terminal flag |
| `nl2charts.requests.active` | UpDownCounter | `{request}` | `+1` on trace start, `-1` on trace end |
| `nl2charts.llm.calls` | Counter | `{call}` | by purpose, provider, model and status |
| `nl2charts.llm.duration` | Histogram | `ms` | by purpose, provider, model and status |
| `nl2charts.llm.tokens` | Counter | `{token}` | by `token_type` (`prompt`, `completion`, `cached_prompt`, `reasoning`) |
| `nl2charts.llm.errors` | Counter | `{error}` | failed LLM calls with error code |
| `nl2charts.transport.attempts` | Counter | `{attempt}` | HTTP attempts with status, HTTP status, retrying flag |
| `nl2charts.transport.duration` | Histogram | `ms` | per attempt |
| `nl2charts.rows.returned` | Histogram | `{row}` | execute results with engine, dialect and truncation flag |
| `nl2charts.validation.checks` | Counter | `{check}` | every validation event with outcome `pass`/`fail` |
| `nl2charts.validation.failures` | Counter | `{failure}` | failed validations by validator, target and reason |
| `nl2charts.callback.errors` | Counter | `{error}` | callback errors and timeouts by hook and error name |
| `nl2charts.telemetry.dropped` | Counter | `{item}` | dropped dimensions or invalid trace context |

The v2 event contract does not carry callback completion timing, so `nl2charts.callback.duration`
from the design table is intentionally absent; the other sixteen instruments are wired.

Metric attributes are low-cardinality enums plus the host dimensions you allow. The default
`metricDimensions: 'all'` forwards every sanitised host dimension; pass an explicit allowlist
(for example `['app.tenant']`) to keep request-scoped identifiers out of metric series. Pass
`histogramBuckets` to replace any of the three default bucket sets (`durationMs`, `tokens`,
`rows`); a non-array, empty, non-finite or negative override falls back to the default.

## 4. Logs

The adapter forwards `LogRecord`s to the injected `logger` or, when no logger is injected, to the
OpenTelemetry logs API when it is present. Logs default to level `error` and `content: 'none'`:

- `none` emits the fixed short template for the event (`validation failed`, `stage failed`, …);
  an over-long value is dropped rather than truncated.
- `redacted` runs your `redact` callback first, then truncates strings to `maxLogValueChars`
  (default 512).
- `full` passes the record's own message through.

Severity maps `debug`→`DEBUG` (5), `info`→`INFO` (9), `warn`→`WARN` (13), `error`→`ERROR` (17).
The nine log events are `validation.failed`, `validation.warned`, `llm.retry`, `llm.error`,
`stage.failed`, `callback.error`, `callback.timeout`, `trace.aborted` and `telemetry.dropped`
(the nine-code closed vocabulary; no ad-hoc event names are accepted).
Each record carries `nl2charts.stage`, `nl2charts.trace.id`, `nl2charts.span.id` when present and
the host dimensions, and its `context` is set to the active exported span so a backend correlates
logs and spans. A logger that throws is isolated; the query is unchanged.

## 5. Host dimensions and bounds

Every surface accepts `dimensions` at construction and per request (the request layer overrides
the construction layer). Dimensions are sanitised: keys and values must be bounded scalars, and
the merged result respects `limits` (`maxKeys`, `maxKeyLength`, `maxValueLength`). A value that
cannot be represented is dropped and counted in `telemetry.dropped`; an invalid inbound
`traceparent` is ignored and also counted. Use `dimensions` for low-cardinality deployment facts
such as tenant, region, route or release — never for secrets, prompts, SQL or row values.

## 6. Operational checks

`telemetry.diagnostics()` reports active spans and traces, cached span contexts, missing-start
and duplicate-end counts, invalid events, forwarded logs and filtered logs. The bridge removes a
trace's state when its root closes, bounds its context and ended-trace caches (512 entries each)
and never grows without limit on malformed events. `telemetry.shutdown()` resolves even when no
SDK is configured and never calls the host's `shutdown()` or `forceFlush()`.

The package ships with real-SDK integration tests (`@opentelemetry/sdk-trace-base` and
`@opentelemetry/sdk-metrics`) covering exported spans, metric data points, histogram bucket
advice, log correlation, sampling, host-provider ownership and no-SDK degradation; see
[the package README](../../packages/otel/README.md).

## Where to go next

- [Observability: stage callbacks, failure callbacks and metrics](77-observability-metrics-and-callbacks.md)
- [Pipeline node callbacks](82-pipeline-node-callbacks.md)
- [Production checklist](07-production.md)
