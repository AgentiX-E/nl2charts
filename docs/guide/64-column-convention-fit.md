# The word a column adds to a name

A question says "the Journey to the West universe". The store holds `'Journey to the West universe'`.
The model writes `'Journey to the West'`, and a database that compares strings by bytes answers
nothing — for a question that is one word from an answer.

This is not a spelling mistake in the ordinary sense. The model wrote the name the *question* used,
and the store wrote the name with the word its *column* adds. Neither is wrong; they are two
conventions for one entity, and the store's is the one that compares equal. `relinkCypherLiterals`
has always repaired two of these: a value in another column (a **relink**), and a value the store
holds under another case (a **recase**). Round 326 adds the third: a value the store holds one
content word away, in the same column (a **fit**), behind a switch no arm gets for free.

## What the released corpus says

The fit was not designed from a hunch. Replaying the rule over the 539 failing statements the
promoted reading recorded — statements already paid for, no model call — finds it in every graph
that has names with a type word:

| graph | statements with a literal one word from a value the gold names (upper bound) | checked against the released archive |
|---|---:|---|
| fictional_character | 26 | **20 fit**, and all 20 fit to the value the gold names |
| geography | 26 | not downloaded |
| company | 17 | not downloaded |
| movie | 15 | not downloaded |
| politics | 2 | not downloaded |
| nba | 1 | not downloaded |
| flight_accident | 1 | not downloaded |

The first column is an upper bound and is labelled as one: it asks only whether a statement's literal
is one word from a literal the gold query names, and a gold literal is a value the store holds by
construction — but the column may hold *another* value one word away, which is the ambiguity the rule
refuses. The `fictional_character` column is the measured one: its archive is on disk, so the rule ran
against what the column actually holds, and it fired on 20 of the 26 — every one of them landing on the
value the gold query names. If that ratio holds, the mechanism is worth between two and three points of
EX, and the shard reading is what says so for real.

Two shapes dominate, and the corpus contains both directions:

- **the column carries the type word** — `Genre` holds `'action film'`, the question says "action
  films", the model writes `'action'`;
- **the question carries it** — `River.name` holds `'Natara'`, the question says "the Natara River",
  the model writes `'Natara River'`.

## What it refuses

A repair that can change *which entity a name refers to* has to be narrower than one that cannot,
so the standard is stated as three conditions and every one of them is checked before an edit:

1. **The value is in the column the statement compared against.** Not another column — that is the
   relink's claim, and it has the relink's evidence. A fit that crossed columns would be that repair
   done with a weaker standard.
2. **Exactly one value in that column is one content word away.** The difference is computed on word
   sets, with stop words dropped and plurals folded, so `Award for Documentary` and
   `Award: Documentary` are the same words in a different style. Two candidates is a column with two
   answers, and a repair that picked one would be choosing an answer rather than finding one.
3. **The word that differs is justified.** Either it is a word of the node's label
   (`FictionalUniverse` → `universe`, `River` → `river`), or it is carried by at least two values and
   by half of the column (`Genre`'s `film`). A column of unique names has no convention, so nothing
   fits into it.

Two statement shapes stop the whole fit, and both are shapes where "the constraint matched nothing"
stops meaning "no rows":

- **a negated constraint** (`NOT x.p = 'v'`, `NOT (x.p = 'v')`) — the miss returns every row, so
  fitting would replace a question that returns everything with one that returns a single row. `NOT`
  appears in 41 of the corpus's 2,348 gold queries, so this is a branch the data exercises;
- **an optional match anywhere in the statement** — the row survives the miss, so the constraint's
  silence is not evidence that it should have matched.

With those guards the repair is **monotone over the arm it extends**: it only fires on a literal the
store holds nowhere, which in a positive constraint can only empty an answer that was already empty.

## What it costs

Nothing in tokens. The fit is a text edit on a statement that has already been generated — the
prompt bytes, the model, the sample count and the bill are the extended arm's own. What it costs is
one scan of the store's text columns, which the promoted arm already performs for its two older
repairs, and one word-set index built from that scan, cached per snapshot (`WeakMap`, so a caller
that rebuilds the owners after a load gets a new index rather than a stale one).

## Turning it on

```ts
import { createGraphLlmGenerator } from '@agentix-e/nl2charts-ai';

const generator = createGraphLlmGenerator({
  provider,
  valueOwners,        // the store's values, built once by `@agentix-e/nl2charts-node/graph`
  resolveValues: true,
});
const delegated = await generator.plan('cypher', question, schema);
delegated.resolved;   // ["'Journey to the West' to 'Journey to the West universe' in FictionalUniverse.name"]
```

`resolved` is a third list rather than part of `recased`, because the two are different claims about
the store: a respelling says the store holds this text in another case, and a fit says the store holds
a *different* text that this one names. A caller auditing what the product did to its statement has to
be able to tell them apart.

The arm that carries the switch is `llm-link-exemplar-mask-resolve` — the promoted arm plus this one
rewrite, and nothing else, so a paired reading of the two prices the fit alone. The default arm does
not have it: an arm's reading is a reading of one pipeline, and a repair that switched itself on would
change every reading already taken.

## See also

- [Value linking](../glossary.md) — the relink and the recase, and why a capped column refuses both.
- [The runner, and the arms](../benchmarks.md) — where the arm's reading is recorded.
