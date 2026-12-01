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

## Round 237: the range rewrite that ran one question, and a single-arm LIDA reading

Two more dispatch blockers surfaced only after the previous fixes let the runs get further. Both
were found in the returned logs, root-caused against real files, and fixed red-first; neither edits
a competitor's method.

**The OpenSearch-SQL `end` rewrite never landed.** Dispatch `46274770789` (the small-database
subset, commit `5af3210`) spent ~55 minutes building the BGE index — `346it [55:06, 9.56s/it]` —
and then stopped at the runner's own guard:

```
the end substitution did not land: the pipeline would run a single question
```

The runner rewrites the entrypoint's row range with `sed -i "s/^end=1$/end=${N}/"`. Reading the
real pin (`run/run_main.sh` at `eaed67e8`) shows why it could never match: the line is
`end=1  #结束行` — two spaces and a trailing Chinese comment — so a `$` end-anchor has nothing to
match. The pipeline would have answered one question against our arm's 346: a pair whose numbers
must not be believed. The fix captures the trailing whitespace instead of requiring end-of-line:
`sed -i -E "s/^end=1([[:space:]]|$)/end=${N}\1/"`, with the guard changed to the same anchored
shape. A bare `end=1` still rewrites, the comment survives, and the engine line is untouched. The
whole rewrite chain was re-verified against the real pin file: engine guard pass, end guard pass,
`end=346  #结束行`, `engine1='deepseek-chat'`. Three red-first tests drive the runner's own `sed`
against copies of the real line, so a future anchor change fails here rather than after an hour of
indexing. The `full` stage was re-dispatched on the fix (`46458968758`, commit `c77a671`) with the
same three-database exclusion.

**LIDA produced a reading — of one arm.** Dispatch `46279240493` (commit `d520f14`) completed:
95 figures drawn, 5 failed, 94 graded by `glm-4.6v` over the declared first-100 prefix, at ¥0.304.

| reading | value |
| --- | --- |
| chart_correctness | **4.53 / 10** |
| readability | **8.05 / 10** |
| bar (36 rows) | 6.08 / 8.44 |
| line (30 rows) | 1.40 / 7.30 |
| pie (19 rows) | 7.11 / 8.47 |
| boxplot (9 rows) | 3.33 / 8.11 |

Correctness is bimodal — 40 figures scored 10 and 49 scored 0, with almost nothing between — and
`line` is the weak mark (1.40). Five rows failed to generate: one `ValueError: The model did not
return a valid JSON object while attempting generate goals` and four `IndexError: list index out
of range` (LIDA's executor returned no chart). These are failure modes of the LLM generation path,
not skips our rule-based renderer can produce.

This is a **single arm**. Only LIDA's figures were rendered and graded in that run. The step was
named "Grade both arms" and its comment claimed the reading was "paired by construction", which
would invite a reader to subtract our published floor from it. That floor is `glm-4.5v` over the
full corpus (3.44 / 6.49); this run is `glm-4.6v` over a declared prefix — a different instrument
on a different row set, so the subtraction is not a measurement. The step is now named
"Grade the LIDA arm with our judge (single arm)" and says so; a red-first test pins that the
workflow neither claims two arms nor invokes a second judge against our render artifact. A real
paired delta needs our arm rendered and graded by this same judge over these same rows, which is a
separate dispatch, not a number this guide asserts.

## Round 238: auditing the parallel items before spending on the paired reading

Round 237 dispatched two same-model runs and left one reading returned (LIDA, single arm) and one
still running (OpenSearch-SQL full). While the full run builds its index, this round advances the
non-blocking items the plan lists — LLM cost audit, Text2Viz generation side, pairing readiness —
without inventing a defect where the mechanism is sound. Three audits ran and found no bug:

1. **Judge cache key.** `eval/text2vis/content-store.ts` hashes the request bytes, PNG bytes,
   model, decode mode (`unstated`/`true`/`false`), output cap and temperature. A `--think on/off`
   A/B cannot collide on one cached answer; a copy of the store under another model is refused by
   the per-row model lock. Nothing to fix, so nothing was changed.
2. **Paired-instrument guard.** `check-text2vis-baseline.mjs:differentInstrument` already compares
   model, endpoint and decode mode, treating a missing `thinking` field (endpoint decides) as
   different from an explicit `false`. Two arms graded by different rulers cannot be read as a
   delta without tripping it.
3. **Pairing root.** `competitors.yml` cuts one subset file (`subset.ts`, with the round-236
   `--exclude-dbs` filter) and hands that same file to the competitor's id-map (`:242`). Our arm
   does *not* read that file: it runs `pnpm bench:bird` (`:217`), which re-samples the split through
   `resolveSettings`. The pairing therefore holds only if the two cutters agree. Round 242 found
   they did not when `exclude_dbs` was set — `run.ts` read `BIRD_LIMIT`/`BIRD_DBS` but not
   `BIRD_EXCLUDE_DBS`, so ours answered all 498 questions while the coordinates named 346 and
   `score.ts` refused the pair as `NOT COMPARABLE`. `resolveSettings` now reads `BIRD_EXCLUDE_DBS`
   with the same trim/de-blank as `subset.ts`; the two arms again sample the same ids. See
   "Round 242" below.

### The one action worth its cost: a real paired Text2Viz reading

The LIDA single-arm number (4.53 / 8.05) is a baseline, not a delta. To price the mechanism — is our
rule-based renderer more stable on `line` and on the rows where LIDA's executor returned no chart —
our arm must be graded by the **same judge, same decode mode, same 100 rows**. The prerequisites
were checked against real artifacts, not assumed:

- **Same rows.** Both arms run `bench:text2vis:dataset` and take the declared first-100 prefix.
  LIDA's five failures are ids `7, 8, 35, 68, 99`, inside the same `0..99` id space our renderer uses
  (the suspected id-space mismatch was disproved in round 236).
- **Same instrument.** LIDA's artifact records `grader: {endpoint: zhipu, model: glm-4.6v}` with no
  `thinking` field (endpoint decides). `resolveJudge` reads the key from `LLM_API_KEY` as well as
  `ZHIPU_API_KEY`, so `text2vis-judge.yml` can name that endpoint. The paired dispatch therefore uses
  `purpose=iteration`, `model=glm-4.6v`, `think=default`, `base_url=https://open.bigmodel.cn/api/paas/v4`,
  `limit=100`, `secret_name=ZHIPU_API_KEY` — which leaves `thinking` unstated on both sides.
- **Cost.** The chart arm is rule-based (`recommendChart` + matplotlib, zero model calls); the judge
  costs about ¥0.30 for 100 rows (the LIDA arm measured ¥0.304). The paired reading is dispatched as
  run `46468322419` on commit `8e329fb`.

No leaderboard number moves here. The paired delta is claimed only when both arms' artifacts return
and pass the same-instrument guard; until then the LIDA reading stays a single-arm baseline and the
OpenSearch full run stays unclaimed. The competitor is not re-run on every commit — these are the two
deliberate same-model dispatches that turn a source audit into a measured mechanism.

## Round 238 result: the paired reading is in, and it goes against our arm

The paired dispatch `46468322419` returned. On the **94 rows both arms actually graded** (same
`glm-4.6v@zhipu`, `think=default`, same first-100 questions), the honest numbers are:

| dimension | our rule-based arm | LIDA (LLM generation) | paired delta (ours − LIDA) |
|---|---|---|---|
| chart_correctness | 1.72 / 10 | 4.53 / 10 | **−2.81** (t=−5.41, p<0.05) |
| readability | 6.35 / 10 | 8.05 / 10 | **−1.70** (t=−5.37, p<0.05) |
| correctness ≥ 8 ("good chart") | 16/94 = 17.0% | 42/94 = 44.7% | McNemar χ²=19.53, p<0.05 |

Before accepting a result this far against us, the shape was audited under the "counter-intuitive
means check for a bug" rule: the report's arithmetic guard passes (100 judged + 0 failed + 1,339
unselected = 1,439 charts; 1,439 + 31 skipped = 1,470 scored), the grader is byte-identical to the
LIDA arm's (`{zhipu, glm-4.6v}`, `thinking` unstated on both sides), the PNGs are real (readability
6.35 is not an empty-image score), and the id spaces join on the same corpus rows — the suspected
id mismatch was already disproved in round 236. No bug explains the gap.

The conclusion is therefore a **measurement, not a defect**: on this small paired prefix, our
deterministic `recommendChart` renderer is significantly *worse* than LIDA's LLM-driven generation
at producing a chart that answers the question, even though its figures score reasonably on
readability. The earlier "line is weak / rule-based may be steadier" hypothesis is **falsified** as
a general claim: our `line` correctness is 0.34/10, `pie` 0.00/10. This is the first paired evidence
that the Text2Viz generation side — not the grader, not the row set — is where our gap to the
training-free leader lives, and it is the concrete target for the next iteration. This reading is a
small sample (94 rows, declared prefix) and does **not** move any leaderboard; it prices a direction,
not a final rank.

## Round 238: the range fix reached the pipeline and exposed a missing dependency

The re-dispatched OpenSearch full run `46458968758` proved the range-rewrite fix landed: it built
the full BGE index (`346it [54:51]`) and entered the multi-agent pipeline — the previous run stopped
at one question. It then failed on `ModuleNotFoundError: No module named 'langgraph'`. Reading the
pin's real `requirements.txt` (nine lines) confirms the omission: `workflow_builder.py` and
`pipeline_manager.py` import `langgraph`, but the manifest never declares it. This is a defect in
the competitor's dependency file, not in its method, and it was invisible until the range fix let
the pipeline run far enough to import that module.

The runner's install step now supplies `langgraph` for the `opensearch-sql` competitor only, with a
comment naming the run and the two importing files. The pinned tree is not edited — it stays
byte-identical at `eaed67e8`, so the eight pipeline nodes, alignments, candidates and vote remain
theirs. Other arms do not pay for a package they never import. Checking every top-level import in
the pin against its manifest found `langgraph` as the only genuinely missing one: `sklearn`,
`requests` and `tqdm` appear in `make_emb.py`, which completed the index, so they are already
available in the runner. A red-first test pins that the install supplies `langgraph`, keeps the
pin's own `-r requirements.txt`, and scopes the extra install to this competitor. `full` is
re-dispatched on the fix; no number is claimed before it returns.

## Round 242: the two cutters must agree, or an hours-long run scores nothing

The pairing root above is a real invariant, not a comment. When the round-241 adapter fix was
dispatched as `46585379630`, the pipeline itself ran correctly: preflight passed, no `NoneType`
errors, the 21-candidate vote fired (`votes:[21,21,21] max vote: 21`), and 321 of 346 questions
were processed before the six-hour GitHub job cap cancelled the job. Yet the `Score` step could
never have produced a number. `subset.ts` cut the competitor's 346 questions with
`BIRD_EXCLUDE_DBS=card_games,codebase_community,european_football_2`, and wrote those 346 ids into
the coordinates; but `eval/bird/run.ts`, which our arm runs via `pnpm bench:bird`, never read that
variable — it sampled from all eleven databases (498 questions). `score.ts` compares the two id
sets, found 346 against 498, and refused: `NOT COMPARABLE — a sample that is easier for one
pipeline`. Every `exclude_dbs` dispatch had this latent defect; none could have been scored.

The fix is one invariant enforced in two places: `resolveSettings` now trims and de-blanks
`BIRD_EXCLUDE_DBS` exactly as `subset.ts` does and removes those databases from `dbs`. Three
red-first tests pin it (a mixed exclusion list, a blank list that is a no-op, and excluding every
database yielding an empty run — never a silent whole split). A real-data check confirms the
repaired arm samples the same 346 ids as the coordinates (hash `753fe1ea7653e21c`), with no
difference in either direction.

The 320 voted statements were recovered verbatim from the job log (each `Processing task:` block
has exactly one `SQL vote is:` line; three samples were byte-checked against the log) and scored by
this repository's own `score.ts` against the aligned ours report. Result, saved as
`eval/baseline/opensearch-sql-minidev.json` and pinned by `test/opensearch-baseline.test.ts`:

| arm | EX on the 346-question subset | paired cells |
|---|---|---|
| OpenSearch-SQL `eaed67e8` @ `deepseek-chat` | **67.05%** (232/346; 320 answered) | competitor-only 50 |
| our `metadata+evidence` @ `deepseek-chat` | 58.38% (202/346) | ours-only 20 |

The competitor leads by **8.67pp** (delta `oursOnly − competitorOnly` = −8.67pp because
`score.ts` defines delta as ours minus theirs; McNemar p=0.0004, MDE 6.77pp — a resolvable size,
not noise). Read the sign carefully: a negative delta means **our arm is behind**. `test/
opensearch-baseline.test.ts` pins that reading. Honest boundaries: 26 questions were unfinished
at the job cap and counted wrong on both sides, so 67.05% is a lower bound for the competitor
(its answered-set accuracy is 72.5%); and this is a baseline recovered from logs, not an official
published number — a run that finishes all 346 would be required for that. The main leaderboard
(BIRD dev 65.93) does not move. No competitor was re-dispatched: the six-hour cap cannot finish
346 questions and re-running it would spend the rival's cost again for no new information.

## Acceptance

TDD red-first throughout; `gate:all` green with all eight packages and all four dimensions ≥95%,
the eval ledger at 99.61/99.61/100/98.40 with 158/158 files at target and no file below its
recorded coverage, 9/9 leaderboards structured, both DB suites wired, workflow scope check clean,
typecheck clean, secret guard clean on 709 tracked files. No leaderboard number moves in this
guide, no competitor method is edited, and the writes to the repository contain no key.
