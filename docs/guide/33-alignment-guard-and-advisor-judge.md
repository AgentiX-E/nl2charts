# Guide 33: Pre-dispatch alignment guard and the opt-in advisor judge

This guide explains two instruments added in round 243. Neither spends a model call, neither moves
a leaderboard, and both exist to stop a specific way of getting a wrong number or wasting an hour.

## 1. Why a dispatch needs a question-set guard

A paired Text2SQL comparison is only a comparison if both arms answer the same questions. The
competitor workflow cuts one subset file and gives it to both arms; round 242 found that our own
arm's runner read `BIRD_LIMIT` and `BIRD_DBS` but not `BIRD_EXCLUDE_DBS`, so an `--exclude-dbs`
dispatch made ours answer all 498 questions while the coordinates declared 346. `score.ts`
correctly refused the pair as `NOT COMPARABLE` — but only at the scoring step, after a 55-minute
BGE index and a thousand model calls.

The fix in `run.ts` makes the two cutters agree. The guard added here makes the failure impossible
to pay for again. `tools/check-competitor-alignment.mjs` runs in `competitors.yml` immediately after
the coordinates are declared and before the competitor pipeline:

```
node tools/check-competitor-alignment.mjs \
  --ours eval/out/bird-eval.json \
  --coordinates eval/out/competitors/${COMPETITOR}-coordinates.json
```

It hashes the two question-id sets and refuses a mismatch with both hashes named. The tool is plain
Node so it runs before any build; its hash is a local reimplementation of `questionSetHash` in
`eval/competitors/coordinates.ts`. `test/competitor-alignment.test.ts` pins byte-for-byte agreement
between the two hashes on empty, single, unsorted, duplicate and 346-question real id sets, so a
future edit to one copy cannot silently diverge from the scorer. A real-data check confirms it
refuses the old 498-vs-346 pair (`a9b51b1b5d60d896` vs `753fe1ea7653e21c`) and passes an aligned
pair.

The guard fails closed: a missing argument, an empty case list, or a coordinates file with no
`questionIds` is a refusal, not an empty set that would pass.

## 2. Why the judge could not measure the opt-in chart form

The product ships two chart forms. The default is deterministic — `recommendChart` picks a mark
and no model is called. The opt-in form asks an advisor to name the mark, and is measured to raise
top-1 mark choice from 45.17% (rule) to 58.57% (`deepseek-chat`) / 59.52% (`deepseek-reasoner`).
But the vision judge's historical correctness number (our 1.72 vs LIDA 4.53 on 94 rows) described
only the default form, because `eval/text2vis/render.ts` hardcoded `recommendChart` on every row.

`render.ts` now accepts a cached advisor. `chartJobsWithAdvisor(rows, advisor)` threads a
synchronous mark decision through the same compilation; `choicesAdvisor(rows, choices)` turns a
cached choices artifact into a question-guarded advisor (a choice belongs to the row at the same
index, and a question not in the population is a refusal). The CLI flag is opt-in:

```
pnpm bench:text2vis:render -- \
  --advisor eval/out/llm-choices.json --keep --artifact eval/out/render-advisor.json
```

With `--advisor`, the judge scores the product's opt-in form on the same rows under the same grader
and makes **zero model calls** — the choices were already bought and cached. Without the flag,
`chartJobsWithAdvisor(rows, undefined)` is exactly `chartJobs(rows)`: all 38 original render tests
pass unchanged, so historical floors and the nine leaderboards do not move.

When the advisor names a mark the table cannot draw, the product's own IR is kept (the same fallback
`assistedChartIR` makes, without a second model question); a name off the mark roster is no advice.

### 2b. Dispatching the advisor judge, and why the artifact had to be committed

Building the instrument was not the same as being able to use it. Round 244 found three reasons a
`text2vis-judge` dispatch could not have scored the advisor form, and fixed each before paying for a
single call:

1. The cached LLM choices lived in `eval/out/text2vis-llm.json`, which is **not tracked** — a GitHub
   runner checks out the repository, so it never had the file. The choices are now committed as
   `eval/baseline/text2vis-advisor-choices.json`, a top-level `{choices, provenance}` document taken
   from the `deepseek-reasoner:mark` arm (the stronger of the two cached readers, 59.52% top-1 versus
   58.57%). The cache's nested `arms[]` shape is not what `--advisor` reads.
2. `text2vis-judge.yml` had no advisor input and drew every chart with a hardcoded command. It now
   declares `advisor` (default `none`, option `cached-reasoner`) and injects
   `--advisor eval/baseline/text2vis-advisor-choices.json` only on an explicit opt-in. With `none`
   the executed render command is byte-for-byte the original line, so no published floor moves.
3. `choices[i]` names a mark for the *i-th scored row*, so a corpus that gained and lost a row keeps
   the length while shifting every answer. `tools/check-text2vis-advisor.ts` runs before any figure
   is drawn and fails closed when the artifact's recorded roster no longer matches the corpus, when
   the length differs, or when a choice names a mark off the roster. Its `--self-test` proves all
   three refusals locally without a corpus or a key; `--self-test-mismatch` exists so a test can
   assert the roster refusal is a real exit, not a decoration.

To grade the advisor form on the same rows as the two existing arms, dispatch the judge with the
same instrument and window that produced them — `glm-4.6v`, `think=default` (the LIDA and rule arms
left `thinking` undeclared), `limit=100`, `secret_name=ZHIPU_API_KEY` — plus `advisor=cached-reasoner`:

```
gh workflow run text2vis-judge.yml --ref master \
  -f purpose=iteration -f model=glm-4.6v -f think=default -f limit=100 \
  -f advisor=cached-reasoner -f secret_name=ZHIPU_API_KEY
```

The three arms are then comparable within row: the rule arm (`46468322419`, correctness 1.82), LIDA
(`46279240493`, correctness 4.53) and the advisor form from this dispatch. A `purpose=iteration`
reading is declared a paired delta on the cheap instrument, not a floor candidate, so it is not
compared against the `glm-4.5v` full-corpus floor. Rendering is zero-call; the only spend is the
vision judge's per-row call (~¥0.30 for 100 rows), paid once and recorded as a baseline rather than
re-run on every commit.

## 3. Reading the same-model gap without fabricating mechanisms

The first completed same-model reading of OpenSearch-SQL (`eaed67e8`, `deepseek-chat`) is kept as a
baseline in `eval/baseline/opensearch-sql-minidev.json`: the competitor scores 67.05% EX on 346
paired questions and leads our `metadata+evidence` arm by 8.67pp (p=0.0004). The artifact records
aggregate McNemar cells, not per-question SQL, so attributing each of the 50 rival-only wins to a
named generation mechanism would require a new paid run or a fabricated label.

`tools/gap-mechanism.mjs` reads only the committed baseline and decomposes what is actually
recorded:

| cell | count |
|---|---|
| competitor-only wins | 50 |
| ours-only wins | 20 |
| net exclusive (= 30) | −8.67pp delta |
| both / neither | 182 / 94 |
| unfinished at the job cap | 26 (unattributed lower bound) |

Split, model, executor, judge and prompt are held fixed by the coordinates file, so the only
coordinate that can carry the difference is the generation/retrieval method. That is where a future
experiment must aim — not at a re-run of a number already held, and not at a claim about individual
mechanisms the artifact cannot support.

## Acceptance

TDD red-first throughout. `gate:all` green: 8302 tests, package coverage ≥95% on all four
dimensions, eval ledger 158/158 files at target (99.61/99.61/100/98.40), 9/9 leaderboards, secret
guard clean on 717 tracked files. No competitor re-dispatched, no model call spent, no leaderboard
number moved.
