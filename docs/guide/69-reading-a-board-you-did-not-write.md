# Reading a board you did not write

The Text2Sparql instrument in this repository has read 20/20 for several rounds. That is not a
success story — it is a corpus that has stopped being able to answer questions. Two arms that both
score 20/20 on twenty questions written here, over a sixteen-triple graph written here, are
indistinguishable, and no amount of care in the harness changes that. A leaderboard row has to come
from the leaderboard's own corpus over the leaderboard's own data.

This guide is about the machinery that does that, and about the two traps that a first attempt walks
into. It is worth reading before adding a board, because both traps are silent: neither produces an
error, and both produce a plausible number.

```
npx tsx eval/text2sparql/run.ts --kg-dir <dir of graphs> \
  --corpus eval/.cache/spider4sparql/dev.json \
  --reference eval/.cache/spider4sparql/zero_shot.json \
  --out eval/out/sparql4-replay.json
```

or, on GitHub: **Actions → sparql-real → Run workflow**. It fetches the archive, the corpus and the
published predictions, and uploads the reading as an artifact.

## Three readings, in the order they decide anything

**Coverage.** `1,034 pairs over 20 graphs; 20 graphs on disk (1 empty), 0 missing`. A board read over
seventeen graphs is a number about seventeen graphs, and the second denominator in every line below is
what keeps that visible. The `(1 empty)` is not decoration: `orchestra.ttl` in the published archive is
a zero-byte file, so forty questions have a blank answer and a twentieth of the board is unanswerable
while every file is present.

**Gold replay.** Every human query is executed against its own graph, and the rows are counted:

```
gold replay: 848 returned rows, 118 returned nothing, 68 failed to run
```

This is the instrument's self-test, and it has to be near-total. A gold query that will not parse
means the corpus normaliser is wrong; a gold that returns nothing means the graph is missing or the
namespace is wrong. Both are faults here, and both look exactly like a model's mistakes if they are
only counted as failures — which is why they are counted in a bucket of their own and printed with
the parser's own sentence.

**A reference row.** `--reference` scores a *published* system's answers with the same comparison:

```
gpt-3.5 zero-shot (published predictions): 117 EA, 11.36% of 1030 (12.16% of the 962 read); 845 wrong, 68 unread
  of those, 70 answered a question whose gold returned no rows (118 of the 1,030 scored have a blank gold)
```

That is the point of the whole file. A new measure has no number anyone should trust, only numbers it
produces; pointing it at answers that were published *with a score attached* is how it earns trust.
The benchmark paper reports 8% execution accuracy for these answers. Reproduce 8% and every later
row is comparable to the printed table; read 30% and the finding is the comparison, not the model.

It read 11.36%, and the second line is why that is not the same claim as 8%: **70 of the 117 correct
answers answered a question whose gold returns nothing**, and a blank answer equals a blank answer.
Take those out and the row is 47 of 1,030 = 4.56%, below 8% rather than above. Neither reading is the
paper's, and trap 4 is the reason.

The first version of this row read 10.78%, and the six points between the two numbers were the
instrument: the gold queries get the default prefix added and the *answers* were run verbatim, so 27
of them were failed for a convention rather than for an answer. An instrument that normalises one side
of a comparison and not the other reports the difference between its own habits — see trap 5.

## Trap 1: the backslash is not a typo

992 of the 1,034 published queries write a property as `:singer\#name`. The obvious reading is that
the file was exported from a CSV, that `#` is the comment character, and that the backslash is
escaping damage to be repaired. Deleting it is wrong:

```
:singer\#name   →  IRI http://valuenet/ontop/singer#name
:singer#name    →  IRI http://valuenet/ontop/singer, then a comment
```

`\#` is `PN_LOCAL_ESC` — SPARQL's way of saying "this character is part of the local name". The
published text is correct, and the "repair" turns the predicate into the class itself. Both halves
are pinned by tests: the file's own text returns two rows, the de-escaped text raises a parse error.
It is the same failure the Cypher side hit in round 329 with `'King''s Landing'`: a dialect's own
escape is not damage, and a harness that guesses is a harness that scores its own edit.

What the file genuinely lacks is the default prefix. Every query is written against `:` and the
namespace is declared once, in the benchmark's tooling (`http://valuenet/ontop/`, the `xml:base` of
the generated ontology). A query run without it fails with an unbound prefix, which is an error
rather than a miss, so `normaliseGold` declares it — and only it.

## Trap 2: the file names a graph differently from the corpus

The corpus says `concert_singer` and `cre_Doc_Template_Mgt`. The archive's files are
`spider_concert_singer.ttl` and `spider_cre_doc_template_mgt.ttl`: prefixed, and lower-cased. A key
that is stricter than that produces a board where 84 questions are attributed to a graph that is
demonstrably on disk, and the reading blames the model. So a key is the file's stem, lower-cased,
with one leading `spider_` removed.

Two files for one graph is a refusal, not a choice — an archive that unpacks both `spider_x.ttl` and
`spider_x.nt` cannot say which one a number was computed over, and picking the first is how two
rounds end up incomparable.

## What "the same answer" means

Execution accuracy compares result sets, not queries. Three decisions are made once, in `ea.ts`:

| decision | rule | why |
|---|---|---|
| row order | ignored | 238 of the 1,034 gold queries carry `ORDER BY`; a correct query that returns the same films unsorted answered the question |
| multiplicity | counted | a missing `DISTINCT` where the gold has one answers with a different multiset |
| columns | by position | `?t1_name` and `?name` are two spellings of one column; arity is checked first |
| numbers | by value | `COUNT` returns `3`, a decimal may be written `3.0`; canonicalised on both sides before the sort |

The number rule is bounded on one side: a token with a leading zero (`007`) is an identifier, not a
number, and is left exactly as written. Comparing it as seven is a false match that no reading would
ever surface, because both sides would be equally wrong.

## Trap 3: a blank answer is a correct answer

118 of the 1,034 gold queries return no rows. That is not a curiosity: an execution comparison asks
whether two result sets agree, and two empty result sets agree. So a model that emits a query which
matches nothing is scored **correct** on every question whose gold is blank, and the reference row
carries 70 such pairs — 60% of its 117 correct answers.

Where the blanks come from is the next trap. 68 of the 118 name a predicate their graph does not hold:

```
flight_2: the graph holds  flights#join-airline
          the gold asks    airlines#ref-uid      (26 of its 80 questions)
```

The archive materialises the foreign key in one direction and the corpus writes the other. A pattern
over a predicate that is not in the graph cannot match, so the question was unanswerable before any
model was called. `eval/text2sparql/conformance.ts` counts this statically — 130 of the 1,034
questions — and the reading prints it, because a reference row without that line is a number about
the model when it is a number about the archive.

That count is read from the file's text, before the engine is opened, and that ordering is the
whole of it: `wta_1` does not parse, and its forty-six pairs are still in the 130, because "this
query names a predicate the file never writes" is a fact about the text. A pair whose graph is not
on disk at all is the one case with nothing to read, and it is reported as unjudged rather than as
counted either way.

The count is a floor, not a cause: a filter whose literal the graph spells differently also returns
nothing. But the direction that matters is exact. If the predicate is absent, no answer can be right.

## Trap 4: one question in the corpus cannot be answered in time

`world_1` pair 764 asks for the average life expectancy of the countries where English is not the
official language. Its gold query correlates the subquery to the outer solution *inside* the
subquery:

```sparql
Filter not exists {
  { select ?t22_name where { ... } }
  FILTER (?t1_name in (?t22_name))
}
```

Oxigraph cannot push that `in` into the subquery's plan, so it re-evaluates the inner join once per
outer row. The graph is 38,148 triples — small — and the statement ran for **sixteen minutes and
forty seconds** without returning before it was killed. The same shape on a generated graph is a
clean scale curve: ten countries cost 117 ms, twenty cost 4.7 s, thirty cost 51.6 s.

A `for` loop over the corpus therefore does not produce a reading; it produces a job that looks hung.
And it cannot be bounded from the same thread: `store.query` is synchronous WASM, so a timer never
gets to run. What bounds it is running the statement somewhere disposable — a worker thread, which
`terminate()` can stop — and that is what `eval/text2sparql/isolate.ts` is:

```
--statement-budget 30        # seconds one statement may run
```

```
budget: 6 statements ran longer than 30000ms and were stopped
```

A stopped statement is counted **unread**, never wrong. The distinction is the same one the failure
buckets make everywhere else in this file: a query the model got wrong is a fact about the model, and
a query this harness refused to finish is a fact about the harness. Folding them together would
understate every arm by the same six questions and hide the corpus's own defect. On the reference
row the split matters twice over, because the published GPT-3.5 answers to these questions hit the
same wall.

The worker is JavaScript with no imports of its own (`eval/text2sparql/worker.mjs`) for a specific
reason: a worker thread does not inherit a TypeScript loader, so a `.ts` worker fails with
`ERR_UNKNOWN_FILE_EXTENSION` under exactly the runner this repository uses. The Oxigraph module URL
is resolved by the host from the package that owns the dependency and handed over in the `open`
message, so the worker cannot disagree with the host about how modules resolve.

## Trap 5: one side of the comparison gets a normaliser and the other does not

No gold query in this corpus declares the default prefix. They are written against `:` and the
namespace is stated once by the benchmark's executor, so every harness must add it before the gold
will parse — `normaliseGold` does, and has from the first round.

The published *answers* are queries in exactly the same convention: 27 of the 1,034 write
`:singer\#name` and begin with `SELECT`. Run verbatim, they fail with `unbound prefix`, which this
harness scores as a **wrong answer** — the model wrote a query that does not execute, which is
defensible until you notice that the same text would have executed in the harness that produced the
number we are trying to reproduce.

```
111 EA  →  117 EA     (6 answers, 0.58 points, all of it the instrument)
```

Six of the 27 flip when the same normaliser runs on both sides: four over graphs with rows, and two
over a zero-byte graph whose gold returns nothing. The rule that generalises is not "add the prefix".
It is: **if a transformation is applied to one side of a comparison, it has to be applied to the
other, or the reading is a difference between two conventions.** `ea.ts` makes the same argument for
numbers, where both sides pass through one canonicaliser before the sort.

Two conventions that *could* have been the difference are not: scoring the 776 wrong answers as sets
rather than multisets flips **0**, and the denominator (11.36% of 1,030 scored, 12.16% of the 962 that
ran, 4.56% of 1,030 with the blank golds out) is printed three ways rather than chosen.

## Trap 6: one dispatch is one draw, and this board prints no error bar

The first reading of our own arm was **478 of 1,034 = 46.23%**. Dispatched a second time to confirm a
fix, the same commit with the same prompt read **483 = 46.71%**.

"The same prompt" is not a claim here, it is a count: 1,182,844 prompt tokens in both runs, identical
to the token, because the description is read out of the graphs. The *answers* are what differ. Paired
question by question over the 966 whose gold runs:

| | questions |
|---|---:|
| correct in both dispatches | 460 |
| correct only in the first | **18** |
| correct only in the second | **23** |
| wrong in both | 465 |
| **discordant** | **41 of 966 = 4.24%** |

One standard error on that pair is 0.66pp, so a delta below **1.33pp** is two draws of one arm — the
exact McNemar p-value for 18 against 23 is 0.533, which is what "no evidence either way" looks like
when it is computed instead of asserted.

A leaderboard row with no error bar is therefore not a slightly imprecise number. It is a number whose
resolution is unknown, and every delta under its floor is a story about sampling. The same pair also
kills a second kind of sentence: 265 of the 1,034 queries are spelled differently between the runs
(`?s` against `?singer`, a `DISTINCT` present in one and absent in the other) and only 41 of them
return a different result. **The comparison is on result sets, so "changed 265 queries" is not
"changed 265 questions"** — and a text diff over the two answer files would report the first number as
if it were the second.

`eval/benchmarks.ts` carries the floor as data (`NOISE_FLOORS`), one row per corpus, because the
share is the model's and the points are the corpus's: 4.31% of 1,532, 4.84% of 496, 4.24% of 966 —
one share, three sizes, three different rulers.

## Trap 7: a validator cannot validate against a graph that holds nothing

The most attractive next step on a board with this shape is SCHEMAFORGE's: check the candidate query
against the schema before returning it, so a query naming a predicate the graph does not hold is caught
rather than shipped. It was built, and it found **72 of 1,034** answers naming a term their graph lacks.

All 72 are on two graphs, and on neither of them is the finding useful:

| graph | flagged | classes / properties the reader got out of the file |
|---|---:|---|
| `orchestra` | 40 | **0 / 0** — the file is zero bytes |
| `wta_1` | 32 | 2 / 5 — the file is truncated, so the ontology is a fragment |

On `orchestra` every term is absent, because nothing is there; the answer is scored correct anyway,
because the gold returns nothing too. A checker without a guard would have "repaired" 40 answers toward
an empty schema — turning a free point into a guaranteed empty. The guard is one line and it is the
whole lesson: **an empty ontology is not a schema the query is wrong about; it is the absence of one.**
A small ontology is different and still reports: one class is enough to say that another is missing.

On `wta_1` the ontology is a fragment, so a predicate missing from it may be the reader's gap rather
than the query's error. The sentence is withheld there and the finding is still reported — a diagnosis
that costs nothing can be wrong out loud; a repair that costs a call cannot.

The archive itself is the other half of that trap. `wta_1.ttl` is **2,228,224 bytes** inside the
published zip, dated 2023-06-10, ending inside `matches#loser_id`. It is not a bad download: the next
largest file is 4,767,608 bytes and loads fine. So 62 questions are unreadable for a reason that will
never change, and every dispatch prints the byte count of any file that ends mid-statement, so that a
size which moves is read as a change in the archive rather than in our reading.

## Trap 8: "it did not run" and "it gave the wrong answer" are different populations

487 wrong answers, replayed through the comparator with a verdict per question:

| what happened | count |
|---|---:|
| ran, returned different rows | 254 |
| refused: aggregate without `GROUP BY` | 135 |
| refused: subquery inside an expression | 66 |
| ran, returned no rows | 27 |
| other syntax | 5 |

**201 never ran at all.** They are not failed reasoning in the sense the word usually carries: SPARQL
1.1 requires a query that aggregates to group by every plain projected variable, and the engine refuses
the query instead of answering it. Fixing the grammar alone — adding the `GROUP BY` the specification
mandates — makes all 135 runnable and **46 of them return the gold's rows**, which is +4.45 points for
zero tokens. The other 89 run and answer differently, because the clause was missing for a reason.

Two lessons follow. A board's "accuracy" is a single number over at least three populations that need
three mechanisms, and the first thing to measure is which one you are looking at. And a repair that is
dictated by the grammar is not a model call: asking a model to apply a rule it was already given costs a
thousand prompt tokens and sometimes gets something else back.

Sent through the pass that ships — the clause, then one call for what the clause cannot fix — 136 answers
became runnable with no model call and 40 with one, 36 repairs did not run either and kept the original
answer, and the board moved **481 → 556: 75 pairs to 0**, exact McNemar p < 0.001, for ¥0.11. The zero on
the before-only side is a constraint rather than a result — an answer that ran is never replaced — and
that is what makes this the one paired reading here that cannot lose a correct answer.

## One graph in memory at a time

The twenty materialised graphs together are much larger than the questions about them. The corpus is
grouped by graph and each group is read inside its own open/close, so a run's memory is one graph
rather than twenty. The cost is that the corpus is visited in graph order rather than index order,
which nothing downstream depends on: the gold result is used inside the group that produced it.

## What this does not yet do

It does not validate a query before answering. The arm alone is one call a question, from a
description of the graph read out of the graph itself, and it scores 46.23–46.71% that way; the
configuration that ships adds a repair that may only replace an answer that did not run, and reads
**53.77% (556 of 1,034)**. The system 18 points above it on the published table (SCHEMAFORGE, 64.18 on
test) differs in a way the mechanism names: it checks a candidate query against a *counterfactual*
schema before returning it, so a query that names a predicate the graph does not hold is caught before
it becomes a confident empty answer. That validator was built and measured against this archive, and
it moves nothing: 72 answers name a term their graph does not hold, all 72 on the two graphs whose
schema cannot be read at all, so none of the findings is repairable. What moved the row was cheaper —
the `GROUP BY` clause SPARQL 1.1 already requires, applied to answers the engine refused — which is why
the repair reads the engine's own sentence instead of re-deriving the schema.

The row is registered as `measured` in `eval/benchmarks.ts`, resolving to
`eval/baseline/spider4sparql-arm.json`, and `test/sparql-baseline.test.ts` recomputes its arithmetic
(percentages from counts, both pairs — the arm's two dispatches and the repair's before/after — and
each half of the bill from the tokens that half reports) so that a baseline cannot drift into being a
memory. The file's top level is the configuration that ships and `armOnly` is the ablation, in that
order, because the row a reader compares against a leaderboard should be the one the product runs.
