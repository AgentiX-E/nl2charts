# The question the fit asks four hundred times

The fit (round 326) is one sentence: *the store holds no value with this spelling, so which of this
column's values is one content word away?* The sentence is cheap. Answering it is not, and round 327
is about the difference.

## What the first implementation cost

The first implementation read the column. For each equality constraint in a statement it walked
every value the column held, split both the value and the literal into content words, and compared
the two sets. On `nba` (a few thousand names) that is invisible. On `politics` the column it asked
about — `Person.name`, in the widest form of the store — holds **522,054** distinct names, and the
shard asks that question often enough that the arithmetic becomes the measurement:

| | per constraint | per shard (390 questions, 3 samples) |
|---|---:|---:|
| comparisons | 522,054 | ≈ 1.2 × 10⁹ word-set comparisons |

The dispatch that first ran it at wide evidence took **forty minutes** and had to be stopped. The
reading said nothing about why, because a reading can only report what it computed: the arm was
three questions worse, and the artifact had no field for "the search never finished".

That is the shape of a performance bug that hides behind a correctness story. The rule was right;
the data was one graph larger than the rule's implementation had ever seen.

And the scan was not the whole of it. With the index in place, the three wide-evidence runs were still
in their measure step at seventy-five minutes, so the question became *which line* is slow. The answer
was the quiet one: the first `resolve` call built a word set for **every value in the store** — a few
million sets, several gigabytes — to answer a question about one column. On a synthetic store of four
million values across twenty columns (the shape of `politics` at wide evidence) that call took **over
six minutes and never returned**; the same store now answers the first question in **1.4 s** and fifty
more in 38 ms. Two costs, one index: the table removed the per-question term, and building the words
per column removed the store-wide one.

## What it does instead

The question is a *neighbourhood* question, so the column is written down once as a table keyed by
word sets. For each value, the table holds one entry per word the value carries, under the key that
value's word set makes **with that word removed** — plus one entry under its own key.

A literal then names at most `|words| + 1` keys: its own word set, and that set with each word taken
out. Both directions of the symmetric difference come out of the same table:

| literal | value | why the keys meet |
|---|---|---|
| `Journey to the West` | `Journey to the West universe` | the value was filed under its own minus `universe` |
| `Natara River` | `Natara` | the literal is looked up under its own minus `river` |
| `Award: Documentary` | `Award for Documentary` | identical word sets, so identical keys |

Nothing can differ by one word without one of those keys matching, which is why this is an index and
not a filter that might miss. Every hit is put back through the sentence that decided it before —
the differing word must be the label's or the column's convention — so the index narrows the search
and never answers it.

The column's **convention** ("the words half of this column carries") moved into the table for the
same reason: it is a property of the column, and recomputing it per question was the other half of
the cost.

## What it costs

Measured on a 522,054-value column, on the machine this was written on:

| | number |
|---|---:|
| build the table | 2.6 s |
| entries in it | 2.1 million (≈ 313 MB) |
| 1,200 literal lookups | 12 ms |
| the scan those lookups replace | ≈ 6.3 × 10⁸ comparisons |

Two decisions follow from that table and both are about *when*, and the second one is the fix that
mattered (the numbers above are from a store where only one column was ever asked):

- **Lazily, per column, including the words.** A graph has ~150 columns and a shard asks about a
  handful. Indexing all of them at snapshot time would spend the repair's budget on columns no
  question reaches — and so would *tokenising* all of them, which is what the first version did.
- **Once per snapshot.** `ValueOwners` is immutable and a shard asks the same question 390 times; the
  table is keyed by the column's own values array in a `WeakMap`, so it is collected with the
  snapshot it describes and a rebuilt store cannot be answered from a stale table.

The measure step of `graph-real.yml` now states its heap ceiling, because it holds one more table
than it did before and an inherited default is a coin flip on the biggest graph.

## The bound, stated

The table's granularity is the word set, so a column whose values all share a skeleton is a column it
cannot narrow: `Squad 1 towers … Squad 5,000 towers` all land under `squad towers` once the number is
taken out, and the search reads that bucket. That is the same work as the scan for that column and no
worse — but it is why the index is a floor on cost rather than a promise about it. Released name
columns are two-word names, so their buckets hold one value, and
`packages/ai/test/graph-fit.test.ts` pins both facts: a 20,000-name column is searched through at
most eight entries, and the degenerate column still gets the right answer.

```bash
npx vitest run packages/ai/test/graph-fit.test.ts
```

## How to tell whether a reading's bill is a bill

The same round records a second number the artifact could not previously state. A three-sample arm
sends the first sample's prompt again on the second and third, and a provider that caches prefixes
bills most of that at the hit rate. `spend.yuan` has always been the **list price** — every prompt
token at the miss rate — so it is an upper bound, and the bound was unmeasured.

`spend.cachedPromptTokens` is now recorded beside it, absent when the endpoint reported no hit count
(which is not the same fact as zero hits). The invoice is computable from the artifact:

```
bill = (prompt − hits) × input_rate + hits × cache_rate + completion × output_rate
```

`yuan` is deliberately unchanged: a cost column that changed its own base mid-series would make
thirty rounds of readings incomparable, and the point of the new field is that the reader can take
the comparable number and the measured number from the same file.
