# The recall-to-prompt seam

Guide 20 introduced four zero-LLM recall primitives. They were real algorithms, but they lived
on the side: a harness mapped vector recall to `table.column` strings and scored coverage on
them, while the product prompt filled its **Likely columns** hint from the lexical linker alone.
The best experimental combination therefore could not reach the product prompt — the exact
experiment/product split that keeps a measured gain from ever being delivered. This guide
documents the seam that closes it.

Like guide 20, this is **provider-agnostic**, calls **no LLM**, and makes **no accuracy claim**.
It is opt-in: every shipped prompt is byte-for-byte unchanged unless a caller supplies the new
input. Nothing here is wired into `SHIPPED_SQL`.

## Why a seam, not a new default

Adding a recaller to a prompt that produced a published number would make that number describe a
prompt nobody ran. So the recall is injected explicitly, and the injection is designed so the
shipped path cannot change by accident:

- When `extraLinked` is absent or empty, `buildAskMessages` returns the same messages it always
  did — verified by a byte-for-byte test against the lexical-only prompt.
- `linking: false` is the explicit "no hint" switch and wins over an injected recaller.
- A column found by both the lexical linker and the vector recaller is merged, never duplicated,
  and its `recalledBy` reports both sources.

## One index, not two

The engine needs an indexed text for each column: the qualified id, the name, aliases and stored
samples. Before this seam the harness built that string in its own copy and the product had no
way to reproduce it. Two copies of an index are two definitions of "recall" that drift apart.

`columnRecallText(table, column)` is now the single builder. The harness's `columnDescription`
delegates to it, and `vectorLinkedColumns` uses it to index the schema before recall. A change to
the index changes both sides together.

```ts
import { columnRecallText } from '@agentix-e/nl2charts-ai';

// "orders.region region area north south" — id, name, aliases, samples, deduplicated
const text = columnRecallText(
  { table: 'orders', columns: [] },
  { name: 'region', type: 'VARCHAR', aliases: ['area'], samples: ['north', 'south'] },
);
```

## Merging recaller lists

`mergeLinkedColumns(...groups)` unions `LinkedColumn` lists by `table.column` identity. It is the
object counterpart of `mergeColumns`: first-seen order and first-seen score win, and `recalledBy`
is unioned and sorted. Scores from different scales are never summed — a column recalled by both
arms keeps the score of whichever arm produced it first.

```ts
import { mergeLinkedColumns } from '@agentix-e/nl2charts-ai';
```

## Injecting recall into the prompt

`vectorLinkedColumns(question, schema, provider, options?)` turns a zero-LLM vector recall into a
`LinkedColumn[]`, tagging each with `recalledBy: ['vector']` and the cosine that ranked it. Pass
that list as `extraLinked` to `buildAskMessages` to union it into the **Likely columns** hint.

```ts
import {
  buildAskMessages,
  createHashEmbeddingProvider,
  vectorLinkedColumns,
} from '@agentix-e/nl2charts-ai';

const provider = createHashEmbeddingProvider(); // or an injected hosted / custom provider
const recall = await vectorLinkedColumns(question, schema, provider, { topK: 4, threshold: 0.7 });
const { messages, linked } = buildAskMessages({
  question,
  schema,
  prompt: { dialect: 'SQLite' },
  extraLinked: recall,
});
// messages[1] now carries "Likely columns: ..." from the union of both arms.
```

`linked` still reports the lexical arm when `extraLinked` is absent, so existing callers read the
same value they always did.

## What this unlocks, and what it does not

It makes an execution-side ablation possible: a caller can now put the union arm's columns into
the **same prompt renderer** the shipped arm uses, then price the difference in execution
accuracy under the Org-secret workflow. That is the prerequisite Z.46 identified before the
recall arms can be quantified.

It does **not** claim that union recall improves accuracy. Field recall of 94% is input coverage;
a larger hint is a larger prompt, not a free gain. A priced `EX`/`R-VES` verdict with a
pre-registered threshold is still required before anything is promoted.
