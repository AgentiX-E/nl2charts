# @agentix-e/nl2charts-otel

OpenTelemetry adapter for nl2charts telemetry events. It maps the `@agentix-e/nl2charts-spec`
version 2 telemetry contract onto host-owned traces, metrics and structured logs, using only the
OpenTelemetry API facade and never importing an SDK into the product runtime.

```bash
npm install @agentix-e/nl2charts-otel @opentelemetry/api
```

`@opentelemetry/api` is a required peer: the adapter imports it at module load, so installing the
package without it fails on the first import — npm installs a required peer automatically, and pnpm
needs the two-package command above. `@opentelemetry/api-logs` is an optional peer the code never
imports at runtime; its record shape is matched structurally. Without a configured host SDK every
call degrades to the API's no-op implementation, so the adapter never throws and never changes
query behaviour.

## Usage

```ts
import { createOtelTelemetry } from '@agentix-e/nl2charts-otel';
import { createAsk } from '@agentix-e/nl2charts-ai';

const telemetry = createOtelTelemetry({
  dimensions: { 'app.tenant': 'acme' },
  logs: 'error',
});

const ask = createAsk({
  /* provider, semantic model, ... */
  observability: telemetry.observability,
});
```

Pass the host's tracer, meter or logger to `createOtelTelemetry({ tracer, meter, logger })` when
you want spans, metrics or logs routed to providers you already own. The adapter never installs
a global provider and never shuts down or flushes the host providers.

- **Traces** — a root span per surface (`nl2charts.<surface>`), stage spans
  (`nl2charts.stage.<stage>`), one `CLIENT` span per LLM call (`nl2charts.llm.<purpose>`) and one
  per transport attempt (`nl2charts.transport`). Validation outcomes attach to the owning span as
  `validation` events. Errors set `SpanStatusCode.ERROR` and an `error.type` attribute; SQL text,
  result rows and prompt content never reach a span attribute.
- **Metrics** — counters and histograms for requests, stages, LLM calls and tokens, transport
  attempts, returned rows, validation, callback errors and dropped telemetry. Metric attributes
  are bounded low-cardinality enums; host dimensions enter metrics through `metricDimensions`
  (defaults to all dimensions, filtered to the names you list).
- **Logs** — structured records for the nine fixed log events. Default level is `error`;
  `content` defaults to `none`, which emits fixed event templates instead of raw message text.
  `content: 'redacted'` applies your `redact` callback and truncates strings to
  `maxLogValueChars` (default 512).

`combineObservability(a, b)` composes two observability configurations, isolating a throwing
handler and preserving each side's log level gate.

## Trace identity

The adapter keeps the library's W3C trace id on every exported span, including spans created
under an inbound `traceparent`. The OpenTelemetry API does not let an adapter choose the span id
an SDK exports (the SDK's id generator owns it), so the library's span id is exported as the
`nl2charts.span.id` attribute and is the span id placed on correlated log records. The library
trace id is always reproduced verbatim.

The v2 event contract does not carry callback completion timing, so the
`nl2charts.callback.duration` instrument from the design table is intentionally absent; the other
sixteen metric instruments are wired.

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
