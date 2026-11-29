# Making a same-model competitor run affordable — and a scorer input that actually lands

Guide 30 wired two training-free leaders to run on this runner under `deepseek-chat`. Wiring is not
a number: the OpenSearch-SQL `full` stage (run `46262543033`) was cancelled after 35 minutes of
BGE encoding with no reading, and the first LIDA dispatch (run `46272716486`) generated its figures
and then failed before the judge could see them. This round fixes both blockers. Neither is a
change to a competitor's method: one is the shape of the question file handed to both arms, and the
other is a missing directory on the path the judge reads.

## Why the OpenSearch-SQL run was unreadable, and what changed

OpenSearch-SQL builds a BGE value index with its own `make_emb.py` over every text column of every
database the subset names. The index is part of its method — substituting our encoder would no
longer be its pipeline — so it cannot be skipped. On run `46262543033`, the subset named three
large databases (`european_football_2` 571 MB, `codebase_community` 460 MB, `card_games` 250 MB),
and the encoder was at `Batches: 767/2411 [36:39<1:25:08]` when the run was cancelled. A 25-question
sample with a ~29pp minimum detectable effect could not have read a 4–5pp pipeline difference even
if it finished.

The fix is to cut the question file before either arm sees it. `eval/competitors/subset.ts` gains
an `--exclude-dbs` flag and a matching `BIRD_EXCLUDE_DBS` environment variable: a comma-separated
list of database ids dropped *before* the sample and the stratified mix are resolved. Because both
the competitor and our own arm are scored from this one file, the pairing is kept by construction —
neither side answers a question the other did not. The excluded databases are removed from the
runner's table manifest too, so the pipeline cannot index a database no selected question needs.

On the real Mini-Dev split, excluding those three large databases leaves **346 questions over eight
small databases** (1–69 MB each), down from 1,281 MB of indexed databases to about 150 MB. The BGE
build that took hours for a 25-question mixed subset becomes a minutes-scale step for a 346-question
small-database subset, and the sample size is large enough to read a pipeline-level difference. The
default exclusion is empty: no existing arm changes, and the cutter refuses an exclusion that would
leave no questions rather than hand over a vacuous file.

The tool reports the pool it actually sampled from. Before this round it printed only the whole
split (498 questions); after an exclusion it also prints, for example,
`excluded card_games, codebase_community, european_football_2, 346 of 498 question(s) eligible`.
That line matters: a rate is a claim about a corpus, and a report that described the full split
while sampling 346 of its questions would be a reader-facing false readout — the same family as the
round-231 `worstFold` and round-233 `NaN%` defects.

The dispatch passes the list through one new `competitors.yml` input, `exclude_dbs`, into
`subset.ts --exclude-dbs`. A red-first test pins that the workflow declares the input (blank by
default) and forwards it; six red-first tests pin the cutter's filter, env/flag parsing, suffix,
empty-pool refusal and honest report. `subset.ts` stays at 100% on all four coverage dimensions.

## The LIDA scorer input that never landed

Run `46272716486` generated the figures and then failed on the final write:

```
FileNotFoundError: .../eval/out/text2vis-render-lida.json
```

The generator creates the PNG directory but never created `eval/out/`, the parent of the render
artifact the judge reads. Every figure was produced; none could be graded because the file that
names them was never written. The fix is local to the write: create `Path(args.artifact).parent`
with `parents=True, exist_ok=True` immediately before `write_text`, rather than relying on the
workflow to pre-create a directory it does not own. A source-level red-first test pins that the
`mkdir` exists and precedes the write, so a future edit cannot silently drop it again.

The `Axes.boxplot() got an unexpected keyword argument 'labels'` lines in the same log are not this
failure: they are LIDA's own executor rejecting a draft and regenerating, caught by the generator's
per-question `try/except` and recorded as a failure for that row. A failed figure is a skip the judge
accounts for, not a masked step — `text2vis-competitor.yml` still has no `|| true` or
`continue-on-error`.

**A second failure the first one hid.** Once the artifact landed, the re-dispatch
(`46274748213`) reached the judge and failed there:

```
text2vis: grading with glm-4.6v (zhipu) at https://api.deepseek.com/v1
... 401: Authentication Fails, Your api key ...umxJ is invalid
```

The chart writer and the chart reader are different endpoints. The judge step set
`JUDGE_ENDPOINT=zhipu` and `LLM_MODEL=glm-4.6v`, so it selected the zhipu key — but inherited
`LLM_BASE_URL=https://api.deepseek.com/v1` from the job level, which the chart writer needs. The
zhipu key hit DeepSeek and every graded call returned 401, so no figure was scored. The fix mirrors
what the working `text2vis-judge.yml` already does: the judge step overrides `LLM_BASE_URL` with
`https://open.bigmodel.cn/api/paas/v4` alongside the model name. A source-level red-first test pins
that the judge stage names the zhipu url, not the inherited writer url — the two endpoint coordinates
must move together or the paired reading never happens. This was invisible until the artifact fix
let the run reach the judge, which is why the first dispatch alone could not have found it.

**A third failure the second one hid.** With the endpoint fixed, dispatch `46276304476` reached
the judge and failed on the row set:

```
judge: the render artifact counted 93 charts and this corpus produces 1439: they are not the same row set
```

The judge's guard compared the competitor's partial render against every job the corpus could
produce, and `--limit` sliced only *after* the guard, so a competitor that answers a declared prefix
could never pass. Fetching the real artifact (run `46276304476`) settled what was actually true:
`rendered=93, failed=7`, with failure ids `7,24,35,67,68,85,99` — exactly the first 100 questions.
Checking the id spaces against the real corpus, the first 100 CSV rows have `familyOfLabel` on all
100 and their `chartJobs` ids are `0..99` with **zero** mismatches, so the suspected id-space defect
was disproved (the fourteenth rule applies to hypotheses too). The guard was the whole problem.

`renderScope` now decides the row set before jobs are built: a full-corpus artifact keeps its
`rendered === jobs.length` shape byte-for-byte; a competitor's declared prefix is accepted when
`rendered + failed === limit`, and the corpus is bounded to the first `limit` rows *before*
`chartJobs` so the failure ids still join on the rows that were drawn. A shape that is neither is
refused — grading it would publish a mean over a population nobody can name. Five red-first tests
pin the pure decision and one end-to-end test drives `entryJudge` through the partial path.
Re-verified against the downloaded artifact: scope `partial, rows=100`, 92 jobs to grade + 8 skips
= 100, every failed id known. No verdict is invented and no row is graded against the wrong
question.

## What is a dispatch, and what is claimed here

Both stages remain dispatch-only: they spend model calls and cannot be authorised by a push. This
round changes only the input shape and the artifact path, so neither number is asserted here. The
OpenSearch-SQL `full` stage is dispatched with `exclude_dbs` set to the three large databases; the
LIDA judge run is re-dispatched with the artifact fix. Their readings — paired EX/R-VES and the
chart-type judge scores — are claimed only when the workflows return them.

## Acceptance

TDD red-first throughout; `gate:all` green with all eight packages and all four dimensions ≥95%,
the eval ledger at 100/100/100/97.95+ with 158/158 files at target, 9/9 leaderboards structured,
both DB suites wired, workflow scope check clean, typecheck clean. No leaderboard number moves in
this guide, no competitor method is edited, and the writes to the repository contain no key.
