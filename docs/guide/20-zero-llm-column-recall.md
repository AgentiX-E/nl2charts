# Zero-LLM column and value recall

The strongest training-free Text2SQL competitors do not win by prompting harder. They win by
finding the right columns and the right database values before a SQL token is generated. This
guide documents the first, deterministic half of that retrieval: it calls **no LLM**, is
**provider-agnostic**, and makes **no accuracy claim**. It is a recaller, not a scorer. The
reasoning half (column extraction, entity extraction, rewrites) is deliberately absent until an
Org-secret dispatch measures its net contribution.

## Why this exists

The repository's original linker, `linkSchema`, fuses four lexical recallers with Reciprocal
Rank Fusion. That is a sound default, but the source of OpenSearch-SQL (arXiv:2502.14913) uses a
different mechanism for column filtering: a **union** of LLM-selected columns, a vector-recalled
set, and foreign keys. Its value index is an embedding index over cells, and its literal repair
uses a deterministic cosine check. Those three pieces need no LLM and are reproduced here so
they can be measured in isolation.

Nothing here is wired into the shipped prompt or `SHIPPED_SQL`. Adding a recaller to a prompt
that produced a measured number would make that number describe a prompt nobody ran. The union
is an explicit opt-in arm for an ablation, never a silent replacement of the default.

## The four functions

All are exported from `@agentix-e/nl2charts-ai`.

### `expandQuestionGrams(question, options?)`

Splits the question into contiguous 1..4 word grams (`maxN` defaults to 4) and injects
question-word hints the way the source does: `who` adds `name`/`person`, `when` adds `date`,
`where` adds `location`/`country`, `which` adds `id`. Grams are deduplicated and kept in
first-seen order. Set `injectQuestionWords: false` for a pure n-gram expansion.

### `vectorRecallColumns(question, columns, provider, options?)`

Embeds the question grams once and each candidate `table.column` once, then keeps a column whose
best gram cosine clears `threshold` (default `0.7`), ranked descending and truncated to `topK`
(default `4`). Ties break on column name, so the returned arm is stable across runs and engines.
An empty column list or a question with no usable words short-circuits without an embed call.

```ts
import { createHashEmbeddingProvider, vectorRecallColumns } from '@agentix-e/nl2charts-ai';

const provider = createHashEmbeddingProvider(); // offline fallback; swap for a hosted one
const columns = await vectorRecallColumns(
  'revenue by sales city',
  ['sales.city', 'sales.revenue', 'customers.name'],
  provider,
);
```

### `mergeColumns(...groups)`

A set union, not a weighted rank. Source-confirmed as `llm ∪ vector ∪ foreign`. First-seen order
is preserved. It does not sort by score, because a union carries no score — the caller decides how
to render the merged set.

### `buildValueHints(question, candidates, provider, options?)`

Ranks `{ column, value }` cells by their best cosine to any question gram (`threshold` default
`0.65`, `topK` default `10`). An exact literal match is pinned to score `1` so it outranks a
merely similar neighbour — the source's exact-match-first behaviour. Each hint carries its score
for auditing.

### `alignSqlValues(sql, hints, provider, options?)` and `repairConcatWithSpace(sql)`

`alignSqlValues` walks `column = 'literal'` predicates. A literal already present as a database
value is left untouched. Otherwise, if its embedding is within `cos` (default `0.95`) of a hint
of the **same column**, it is replaced by that hint's spelling. Only the nearest hint wins; hints
of other columns never apply. The result is `{ sql, replaced }`, where `replaced` is an audit trail
of `{ column, from, to, score }` — so a caller can see exactly what was rewritten. It never
invents a value and never calls an LLM.

`repairConcatWithSpace` is the pure style rule that rewrites `a || ' ' || b` to `a, b`.

## Provider-agnostic by construction

Every embedding goes through the injected `EmbeddingProvider` — the same contract used by value
retrieval. A hash fixture, a hosted endpoint, or a user-supplied provider are all accepted.
`cosine` throws on dimension mismatch and the provider rejects short batches, so a wrong vector
cannot silently produce a plausible rank. This is what lets the same code run as a zero-cost
harness proof locally and as a priced reading in the Org-secret workflow.

## What this does not claim

- It does **not** claim an execution-accuracy gain. Better column recall means a better prompt
  input, not a more correct SQL statement.
- It does **not** call a hosted model locally. A hash provider is a deterministic algorithm, not a
  stub, and has no semantics; a strong signal from it proves the mechanism runs, not that the
  recalled columns are semantically right.
- It does **not** promote anything to the shipped path. Promotion requires an execution-side
  ablation with a pre-registered threshold in a real dispatch.

For the measurement discipline behind these statements, see
[Paired value-grounding pricing](18-value-pricing.md) and
[Partial-coverage pricing](19-partial-coverage-pricing.md).
