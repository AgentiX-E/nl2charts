# Pricing the recall seam in execution

This guide closes the last gap between a cheap measurement and a shipped one. Guides 20–22
reproduced OpenSearch-SQL's training-free column recall and measured its reach with a
zero-LLM ruler: on BIRD dev the union of the lexical hint and a deterministic vector recall
raised gold-column hint coverage from 32.1% to 36.9% (+4.8pp, 281 gained / 0 lost).
Guide 23 wired that same recaller into the product's public `createPipeline().ask`. What none
of them did is answer the only question a leaderboard cares about: does the extra hint change
the SQL that executes? This guide describes the arm that measures that, and how to price it
without spending more than the mechanism is worth.

## Why a separate arm, not a flag

The execution harness already treats every comparison as a pair of arms that differ by exactly
one lever. A run whose two arms differ in two ways measures an order of operations, not a cause.
So the recall seam enters the harness as one more arm — `inline+evidence+recall` — whose parent
is `inline+evidence`:

- same assembled card, same dataset hint, same `linking: true`, same notes, repairs and schema;
- one addition: a deterministic offline `EmbeddingProvider` handed to the `createPipeline` seam
  that guide 23 opened, so the vector recall is merged into the "Likely columns" hint;
- nothing else. The directory's pairing tests fail if a second lever slips in, and they read the
  arm catalogue on every push, so the invariant cannot silently rot.

`linking: true` is deliberate: `linking: false` is the harness's explicit "no hint" switch and
wins over an injected recaller. Pairing a recall arm with a `linking: false` parent would inject
a recaller into a prompt that refuses to render it — a no-op priced as an experiment.

## Why a hash embedding, and what it costs

The recaller is `createHashEmbeddingProvider()`: deterministic, offline, keyless, and free. Two
reasons, both about the integrity of the measurement rather than the convenience:

1. **Reproducibility.** A dispatched reading must be re-takeable. A hosted embedding can return
   different vectors after a model update; a hash cannot. The same question and schema always
   inject the same columns, so a later run reproduces the exact prompt.
2. **Cost isolation.** The comparison is meant to price the *hint's* effect on execution. If the
   recaller itself spent embedding calls, the bill would mix two mechanisms. With a hash, the
   only paid calls on either arm are the SQL generations — identical in count — so the delta in
   EX/R-VES is attributable to the hint alone and the token bill differs only by the hint's
   extra characters.

The honesty boundary matters: a hash recaller is the same instrument guide 22 used for the
+4.8pp ceiling, so the execution reading prices *that* instrument. It is not a claim about a
hosted embedding's recall quality; swapping the provider is a different instrument and a
different reading.

## The seam, end to end

`eval/bird/recall-arm.ts` holds the whole decision in one testable function:

```ts
export function recallProviderFor(arm: RecallBearing): EmbeddingProvider | undefined {
  return arm.recall === 'hash' ? createHashEmbeddingProvider() : undefined;
}
```

Absent the lever it returns `undefined`, the caller omits `recallProvider`, and every existing
arm renders byte-for-byte what it did before the field existed. Present, it returns a fresh
provider; `pipelineFor` in the execution driver hands it to the same `createPipeline` call the
product uses. One recaller, one index text, one injection point — experiment, product and now
execution share the path, so there is no second implementation to drift out of agreement.

## Running the reading

The arm is registered on demand, not in the routine chain: it answers a question about a
mechanism, not about the product a CI push ships. Dispatch both arms together so the pairing
is by construction:

```console
BIRD_ARMS=inline+evidence,inline+evidence+recall \
BIRD_SPLIT=dev \
pnpm bench:bird
```

Use a declared sample for a cheaper directional reading (`BIRD_LIMIT`), and the whole split for
a published floor. `bench:spend` prices the dispatch before it leaves, and its `limit` is the
number of **calls**, not questions: the workflow computes `CALLS = questions × arms`. On
`deepseek-chat` the full two-arm dev split is 3,068 calls, projected at ¥7.46 with the 1.5×
safety factor (¥0.0016 a call) — inside the ¥10 budget, no `accept_cost` override needed. A
one-third paired sample is about ¥2.5 for both arms. The hash recall adds no embedding spend, so
the only paid calls are the SQL generations, identical in count on both arms.

## Reading the result back

The artifact carries both arms' EX, token counts and per-question outcomes. Read them with the
same instruments every other BIRD reading uses:

```console
pnpm bench:bird:pair <artifact> --pair inline+evidence,inline+evidence+recall
pnpm bench:bird:ves <artifact>
pnpm bench:bill <artifact>
```

`bench:bird:pair` gives the paired EX delta and exact McNemar p over the discordant questions;
`bench:bird:ves` gives R-VES; `bench:bill` turns the token columns into yuan at the published
table in `eval/price.ts`. A significant positive delta prices the guide-22 ceiling in execution
terms and is the evidence needed to consider making the recall lever a shipped default. A null
or negative delta is equally informative: a better hint list that does not change the SQL is a
hint list the model already ignores, and the mechanism belongs back in the experiment folder.

## The first reading: a null, read honestly

The first full dispatch (`bird-dev` run `46218178096`, commit `f88249be`, 1,532 scored questions,
`deepseek-chat` served by `deepseek-flash`, ¥7.46 ceiling against a ¥10 budget) returned:

| arm | EX | strict pass | prompt tokens | charged tokens |
| --- | ---: | ---: | ---: | ---: |
| `inline+evidence` (lexical parent) | **61.75%** (946/1532) | 875 | 676 | 241 |
| `inline+evidence+recall` (union) | 61.62% (944/1532) | 878 | 684 | 249 |

The paired reading is the one that counts: **31 wins, 34 losses, exact McNemar p = 0.9076** —
−0.13pp, well inside noise, on a prompt the lever changed for 1,202 of 1,532 questions. The
recall arm costs 3.3% more per call (the eight extra hint characters) and is not more accurate.
The strict-pass column moved the other way by three cases, which is the same non-signal viewed
through a stricter grader.

This is a null result, and it is worth more than the ceiling that preceded it. Guide 22 showed
the union hint covers 4.8pp more gold columns; this reading shows that covering more columns
does not make the generator write better SQL on this prompt and this model. The extra columns
reach the prompt — the lever changed 78% of prompts and the byte count grew — but the model does
not act on them. The mechanism is wired correctly (wiring was the engineering defect this round
closed); the hypothesis it was built to test is what failed.

The honest next step is not to tune the recaller or push the hint harder. A hint the model
ignores is not a retrieval problem; adding more columns to a list already ignored would spend
more tokens to move nothing. The next budget belongs where a paired reading shows a signal the
generator actually acts on — the model-side generation path (a stronger or reasoning provider,
an agent that inspects the schema) rather than a wider hint list. The recall arm stays registered
and on demand as the instrument that settled this question, and the +4.8pp ceiling stays in the
ledger as a true statement about hint coverage, explicitly not an accuracy claim.

Two measurement caveats, recorded because a reader should price them: the served model was
`deepseek-flash` (the historical `deepseek-chat` alias is routed there by the provider), so the
reading describes that endpoint; and the R-VES step reads only the declared floor arm
(`inline+evidence`, R-VES 0.5627, floor 0.5827), because the dev pair declaration has not been
extended to the new arm — a paired R-VES would need that declaration, not another dispatch.
