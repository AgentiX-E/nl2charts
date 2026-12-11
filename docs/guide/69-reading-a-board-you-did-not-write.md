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

**Coverage.** `1,034 pairs over 20 graphs; 20 on disk, 0 missing`. A board read over seventeen graphs
is a number about seventeen graphs, and the second denominator in every line below is what keeps that
visible.

**Gold replay.** Every human query is executed against its own graph, and the rows are counted:

```
gold replay: 1,031 returned rows, 2 returned nothing, 1 failed to run
```

This is the instrument's self-test, and it has to be near-total. A gold query that will not parse
means the corpus normaliser is wrong; a gold that returns nothing means the graph is missing or the
namespace is wrong. Both are faults here, and both look exactly like a model's mistakes if they are
only counted as failures — which is why they are counted in a bucket of their own and printed with
the parser's own sentence.

**A reference row.** `--reference` scores a *published* system's answers with the same comparison:

```
gpt-3.5 zero-shot (published predictions): 84 EA, 8.12% of 1034 (8.15% of the 1031 read)
```

That is the point of the whole file. A new measure has no number anyone should trust, only numbers it
produces; pointing it at answers that were published *with a score attached* is how it earns trust.
The benchmark paper reports 8% execution accuracy for these answers. Reproduce 8% and every later
row is comparable to the printed table; read 30% and the finding is the comparison, not the model.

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

## One graph in memory at a time

The twenty materialised graphs together are much larger than the questions about them. The corpus is
grouped by graph and each group is read inside its own open/close, so a run's memory is one graph
rather than twenty. The cost is that the corpus is visited in graph order rather than index order,
which nothing downstream depends on: the gold result is used inside the group that produced it.

## What this does not yet do

It does not dispatch an arm of this repository. The board is loaded, the gold queries run, and a
published system is scored with the same comparison — that is the instrument, calibrated. Reading
*our* EA on it needs the ontology per graph turned into a prompt, which is the next step and is
named as such in `eval/benchmarks.ts` rather than left for a reader to assume.
