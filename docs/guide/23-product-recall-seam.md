# Wiring zero-LLM column recall into the product ask

Guides 20–22 built a zero-LLM column recaller, welded an `extraLinked` seam into the prompt
builder, and priced that seam with a free hint-coverage ceiling. All three stopped one step short
of the product: the public entry point `createPipeline().ask` had no way to hand a recaller to the
builder, so a shipped caller could not reproduce the measured union arm even if it wanted to.
This guide documents the last mile — the seam now reaches the public API — and what a caller has
to do to use it.

## Why the last mile mattered

The tenth standing question asks for a guarantee that the best experimental combination can reach
the product automatically, with no split and no drift. Up to round 226 that guarantee did not hold:

- the **experiment arm** (`bench:bird:recall-seam`) rendered its union prompt with
  `buildAskMessages({ ..., extraLinked })`;
- the **product arm** (`createPipeline().ask`) called `buildAskMessages` with no `extraLinked` at
  all, because `PipelineOptions` had no field to carry one.

Two arms, one builder, but only one arm could enter the union. That is a split by construction: no
amount of ceiling evidence could change a shipped prompt, because the shipped prompt had no input
for it. Round 227 removes the split at its root — both arms now obtain their recall through one
function, `resolveExtraLinked`.

## One recaller, one index, one injection point

`resolveExtraLinked(question, schema, provider, options)` is the single seam:

- with **no provider** it returns `undefined`, and the caller omits `extraLinked` entirely, so the
  prompt is byte-for-byte the lexical one and **no embed call is made**;
- with a **provider** — the deterministic hash provider, a hosted endpoint, or a user-supplied
  `EmbeddingProvider` — it returns the same `LinkedColumn[]` the measured union arm uses, via the
  same `vectorLinkedColumns` and the same `columnRecallText` index as the harness;
- with an **empty schema** it returns `[]` without calling the provider, so an opt-in ask on a
  schema with no columns still embeds nothing.

`createPipeline().ask` calls it before the builder and skips the call entirely when `linking` is
`false` — paying for vectors the builder would discard is a cost with no effect. The result is
merged into the "Likely columns" hint by the same `mergeLinkedColumns` that already unions the
lexical recallers, with first-seen order and scores that are never summed across scales.

## Using it

```ts
import {
  createHashEmbeddingProvider,
  createPipeline,
  type EmbeddingProvider,
  type LlmProvider,
} from '@agentix-e/nl2charts-ai';

const llm: LlmProvider = /* your LLM provider */;
const recall: EmbeddingProvider = createHashEmbeddingProvider(); // zero-LLM, offline

const pipeline = createPipeline({
  provider: llm,
  recallProvider: recall,          // opt-in; omit to keep the shipped prompt unchanged
  recallOptions: { topK: 4 },      // optional; defaults to the recaller's own
});

const result = await pipeline.ask({ question: 'revenue by region', schema });
// result.linked now carries the vector columns, each tagged recalledBy: ['vector'].
```

A hosted provider is substituted by the same one-line change the pricing tools use: pass any
`EmbeddingProvider`. The key stays in the caller's environment and is never stored by the
library. No LLM call is added by this seam — the recall is embedding-only; the reasoning model
that writes SQL is still the caller's own `LlmProvider`, and a reasoning ("strong") provider works
unchanged, as a red-first test pins.

## What this does and does not claim

This is **wiring, not an accuracy result**. It guarantees the experiment and product arms take one
code path, so a later priced dispatch measures the mechanism rather than a drift between two
renderers. The default is byte-identical and embed-free, so no existing caller or published number
moves. The +4.8pp hint-coverage gain in guide 22 is still a ceiling, not an execution accuracy;
a dispatch that prices this in EX/R-VES under the Org-secret workflow remains the next step. The
eight red-first tests in `test/pipeline-recall.test.ts` pin the default path, the injected path,
the `linking:false` guard, the empty-schema guard, and the reasoning-provider case.

## Paying for the schema once, not on every question

Vector recall embeds two sides on each ask: the question's grams (`retrieval-query`) and every
column of the schema (`retrieval-document`). The question changes; the schema does not. A hosted
embedding endpoint recomputes the identical document vectors on every ask, which is both repeated
cost and repeated quota, and the ranking cannot change because the vector is a pure function of
the text and the model.

`createPipeline` therefore wraps the supplied recall provider with `withEmbeddingCache`, one cache
per pipeline:

- identical texts inside one batch are sent once and the vector is repeated at each position;
- a later ask sends only the texts the cache has not seen and reports only the tokens that call
  spent; an all-hit ask makes no endpoint call and omits `usage`;
- the cache is bounded (4,096 texts by default, least recently used evicted first) so a long-lived
  process answering over many schemas cannot grow without limit;
- a single batch larger than that bound still returns one vector per input in request order; the
  bound governs what later calls can reuse, not what the current call gets back;
- a provider failure is not cached, so a retry after an outage asks the endpoint again.

The wrapper is also exported for callers that embed outside the pipeline, for example an
experiment harness calling `vectorLinkedColumns` or `buildValueHints` directly:

```ts
import { createHashEmbeddingProvider, withEmbeddingCache } from '@agentix-e/nl2charts-ai';

const cached = withEmbeddingCache(hostedProvider, { maxEntries: 8192 });
```

Vectors, order and dimensions are unchanged, so the ranking and the rendered prompt are
byte-identical; the only difference is the invoice. On a 100-column schema a second ask over the
same schema sends the query grams alone instead of all 100 document texts.
