# @agentix-e/nl2charts-ai

The natural-language layer: schema linking, prompt construction and provider-agnostic LLM calls.
Install this when you want a question turned into a guarded SQL statement; the runtime in `core`
does not need a model and works without it.

```bash
npm install @agentix-e/nl2charts-ai
```

Subpath exports:

- `@agentix-e/nl2charts-ai/linking` — schema linking helpers.
- `@agentix-e/nl2charts-ai/llm` — the provider-agnostic LLM interface.
- `@agentix-e/nl2charts-ai/graph` — question-to-graph-query (`createGraphAsk`, `createGraphLlmGenerator`).

Bring your own `LlmProvider`: the layer does not lock you to one vendor. API keys are read from
your environment and never stored in the package. See the
[installation guide](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/02-installation.md).

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
