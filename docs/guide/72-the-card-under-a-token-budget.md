# The card under a token budget

A schema card has one job: put the columns in front of the model. It also has one hard limit: the
prompt has to fit. Until now the limit was counted the only way this repository could count without
a provider — **one line per column** — and the policy behind it was the simplest one available: write
columns in card order until the line budget is gone, then stop.

That policy is not neutral. It means the columns a card keeps are decided by the order the loader
read the schema in, so a table that arrives late does not lose its least useful column — it loses all
of them. `@agentix-e/nl2charts-ai` now ships a second policy beside it, and a way to state a budget
in tokens rather than in lines:

```ts
import { renderMacSqlCard } from '@agentix-e/nl2charts-ai';

const card = renderMacSqlCard(schema, { tokenBudget: 400 });
```

Absent, nothing changes: `tokenBudget` is opt-in and the line budget path is byte-identical, because
every reading this repository has taken of this card was taken under the line budget.

## 1. Two policies, one cost model

| policy | order | when a field does not fit |
| --- | --- | --- |
| `positional` | card order | ends the card; everything behind it is dropped too |
| `weighted` | descending weight, ties by card order | skips it and keeps going |

The skip is the whole difference. A forty-token field that cannot pay its way no longer ends the
card, it just does not get in — and a six-token field behind it still can.

Both policies pay for a table header **once**, charged to the first column of that table that
survives. A header is a shared cost: charging it per column would make wide tables look expensive
and narrow ones free, and the two arms would then differ in their cost model as well as their order.
A table that keeps no column keeps no header either, because a header with nothing under it is a line
the model pays for and cannot use.

**The output stays in card order under both policies.** Selection is by weight; presentation is a
schema. A card reordered by a per-question weight is a card whose prefix changes on every question,
and the card is the part of the prompt a provider can cache. A selection rule that keeps more columns
and gives up the cache hit on four thousand tokens is not a saving.

## 2. What is a weight, and what is not

There are two facts here and they are not the same kind of fact.

- **`weight`** is a guess about usefulness. This module uses two values and no more: a key column
  (primary or foreign, judged from the name and the table's join hints) outranks a value column. A
  card has no signal that says one non-key column matters more than another until a question is
  read, and inventing one — a length heuristic, an entropy proxy — would be a tuned weight with no
  reading behind it.
- **`required`** is not a weight. A column the question spells out cannot be dropped by any budget,
  because the answer cannot be written without it. Both policies honour it, so the difference between
  them stays attributable to ordering alone. A budget smaller than the required fields is *reported*
  (`overCommitted`) rather than silently overrun.

## 3. The counter is a parameter

`estimateTokens` is a heuristic and says so: a CJK character is one token, Latin text is about 3.5
characters per token, and the estimate is deliberately biased upward because an over-estimate trims a
column that would have fit while an under-estimate sends a prompt the provider truncates.

The defect it exists to avoid is the obvious one: `text.length / 4` prices ten Chinese characters at
three tokens, so a card that is mostly Chinese goes 2.7× over the budget it thought it had. If you
hold a real tokenizer, pass it — the counter is an argument, not a constant.

```ts
renderMacSqlCard(schema, { tokenBudget: 400 });                 // the built-in estimator
trimToBudget(fields, { budget: 400, countTokens: myTokenizer }); // yours
```

## 4. What the budget does to a real card

`pnpm bench:bird:card-budget` measures both policies on the schemas this repository sends — BIRD
Mini-Dev's 11 databases, 798 columns, 500 questions — with zero model calls. Field retention is the
share of a database's columns the budget still shows; *gold* retention is the share of the columns
the gold statement names.

| tier | schema kept (positional → weighted) | gold columns kept | questions where they differ |
| ---: | --- | --- | ---: |
| 200 | 20.7% → 24.3% | 23.2% → 35.7% | 374 |
| 400 | 40.8% → 44.5% | 49.5% → **58.8%** | 430 |
| 800 | 59.1% → 61.8% | 68.4% → 74.4% | 382 |

Two readings, both uncomfortable and both worth stating:

**A 400-token card shows 44.5% of the schema and 58.8% of the columns the answer needs.** The budget's
cost is not spread evenly across the schema; it lands where it hurts. That is the argument for
treating a budget as a policy with a floor rather than as a number to set as low as it goes.

**Weighting does not keep more fields because it weights better — it keeps the right ones.** An arm
whose weights come from the gold statement scores *worse* on field retention than the flat one
(41.7% against 44.5% at 400 tokens), because a count is maximised by small fields and a
relevance-weighted order spends its budget on the large ones. The metric that shows the weight
working is gold retention, where that arm reaches 100% by construction. A report that quoted only the
first number would have concluded the opposite of the truth.

## 5. What this is not

A retention is not an accuracy. This reading makes no model calls, so the table above prices what a
budget does to a card, not what it does to an answer. The paired dev dispatch has now been run
(`49337262241`, 1,532 questions, same endpoint, question by question against `macsql-prompt` at
3,694 prompt tokens per case): the 300-, 400- and 800-token cards scored 49.28%, 51.11% and 48.56%
against 64.30%, a drop of 13.2 to 15.7 points (exact McNemar p ≤ 1.4e-33) for 29-41% fewer prompt
tokens, mostly because trimmed wide tables drop columns the statement then asks for
(`no such column`). The workflow's own gate refused the result as a regression rather than a result,
and **`budgets.cardTokens` therefore stays `null`**: the token budget remains an opt-in capability,
stated by a deployment, never a default. `pnpm gate:context-budget` refuses a ledger whose arithmetic
does not follow from its own counts, whose weighted arm lost to the positional one at any tier, or
whose oracle row does not keep every gold column it pinned.

The two reference numbers to take from this guide: **400 tokens keeps 58.8% of the columns the gold
statement needs under the weighted policy, against 49.5% under the order-based one** — 9.3 points
recovered at no cost, because the policy needs nothing the product does not already have — and the
paired reading says that recovery is still not enough to pay for itself in accuracy.
