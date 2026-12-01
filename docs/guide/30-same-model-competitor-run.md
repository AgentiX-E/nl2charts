# Two training-free leaders, now run on our runner under our model

Rounds 232 and 234 read OpenSearch-SQL and LIDA at the source and concluded that every
mechanism was either ported, priced, or out of scope for a question-answering product. The honest
objection to both audits was the same: *reading a competitor is not running it*. A source audit can
say a mechanism is present here; it cannot say the competitor's whole pipeline is not stronger than
ours, because that claim needs the two pipelines on the same questions with the same model and the
same judge. This round answers that objection for both leaders by wiring each into this runner and
holding the model coordinate fixed at `deepseek-chat`.

No leaderboard number in this guide is asserted from the audits. The two dispatches produce the
numbers; this guide records what was built, what the instrument measures, and what the reading of
the generation-side gap actually supports.

## OpenSearch-SQL: from a cited GPT-4o number to a pinned DeepSeek run

OpenSearch-SQL was the most-cited system in `benchmarks.md` and the strongest training-free
Text2SQL result on BIRD (69.3% dev EX), yet it had never been run here. The two reasons were both
real: its 69.3 was measured on GPT-4o, and its data path needs a BGE value index over cells and
column names. Neither is a reason to avoid a same-model comparison — they are the two things a
same-model comparison must handle.

The pin (`eval/competitors/pins.json`, commit `eaed67e8…`, MIT) carries the adapter
(`eval/competitors/patches/opensearch-sql-deepseek.patch`). It changes only how a request is
*addressed* — endpoint, key and model name in `gpt_req.get_ans`, the `/chat/completions` path and
`Bearer` scheme the raw `requests` client needs, routing the quote-wrapped `deepseek-chat` engine
to that OpenAI-compatible requester, and fanning DeepSeek's unsupported `n=21` into 21 single calls
the vote reassembles. It touches no pipeline node, no prompt and no sampling count: the eight
nodes, the self-taught Query-CoT-SQL few-shots, the SQL-Like intermediate language, the three
alignments, the 21 candidates and the result-set vote are all theirs. Four early dispatches failed
because the adapter had never actually run (`model_chose` returned `None` on every node); round 241
fixed that and added a preflight (below). Tests in `test/competitors-opensearch-llm.test.ts`
execute the real patched `model.py` against a local OpenAI-shaped HTTP server — real sockets and
JSON, not a stubbed `get_ans` — so a text-only patch can no longer look green while the pipeline
never addresses the model.

The runner (`.github/competitors/opensearch-sql.sh`) handles the shape mismatch that made this
competitor harder than MAC-SQL or CHESS. OpenSearch-SQL reads `Bird/data_preprocess/dev.json`,
`Bird/data_preprocess/tables.json`, a shipped `Bird/fewshot/questions.json` and per-database BGE
embeddings — not our subset. The runner:

1. rebuilds `dev.json` from our `${COMPETITOR}-subset.json` on every run and refuses to fall back to
   the repository's own full `dev.json`, which would score a question set we did not pair on;
2. filters the table manifest to the databases the subset actually names;
3. builds the BGE index with their own `make_emb.py` and their pinned `bge-base-en-v1.5` — the
   embedding is part of their *method*, not a model coordinate, so substituting ours would no
   longer be their pipeline;
4. rewrites the engine name and the half-open row range (`--end` defaults to one, which would
   silently measure a single question);
5. copies the `-vote.json` output, keyed by question id, into the path the scorer reads.

The intake state machine advanced honestly: `test/competitors-intake.test.ts` now asserts that
OpenSearch-SQL left `released + unpinned = a task` and entered `released + pinned = runnable`, with
the pin naming the same repo and sha the claim records. Nine red-first tests in
`test/competitors-opensearch-adapter.test.ts` pin the adapter contract; the probe step on the real
GitHub runner reports `pinned: yes`, 8/8 probe files, `adapter patch: applies`, `requirements: 8
pinned lines`.

## LIDA: from a source audit to a Text2Viz competitor on the same judge

LIDA was pinned in the round-234 audit but never run, because it is a chart system and the BIRD
`competitors.yml` scores SQL statements with `oracle.py`. Adding a chart producer to those pins
would make the SQL scorer read a chart as a statement. LIDA therefore gets its own config
(`eval/text2vis/competitors/lida.json`), runner and dispatch workflow
(`.github/workflows/text2vis-competitor.yml`), kept separate from the SQL pins by a red-first test.

The comparison holds three things fixed:

- **The questions.** A Text2Vis row carries an independent `Table Data` CSV and a `Question`. The
  generator (`.github/competitors/lida-generate.py`) gives the table to LIDA's `Summarizer` and the
  question to `Goal.question`. The product-form difference the audit recorded — LIDA explores a
  dataset, we answer a question — is removed by supplying the question as the goal, not by
  weakening LIDA's pipeline.
- **The writer model.** LIDA is model-agnostic through `llmx`; its OpenAI provider reads
  `OPENAI_API_KEY` and the OpenAI SDK reads `OPENAI_BASE_URL`, with the model name passed through
  `TextGenerationConfig`. That is an environment configuration, not a source edit, so the
  Summarizer, VizGenerator, scaffold and executor are untouched. The runner asks for matplotlib,
  which the scaffold supports directly, and renders each program to a PNG.
- **The reader.** The figures are graded by this repository's own vision judge on the corpus's own
  chart-type label — not by LIDA's six-dimension evaluator. The chart writer (DeepSeek, text-only)
  and the chart reader (`glm-4.6v`, vision) are different jobs; the workflow overrides `LLM_MODEL`
  at the judge step so a text model is never asked to read a PNG.

Nine red-first tests in `test/text2vis-lida-adapter.test.ts` pin the config, the runner pair and the
dispatch contract, including that the Text2Viz judge is used and no step is masked by `|| true` or
`continue-on-error`.

**A bug the pre-dispatch source check caught.** The first generator draft called
`manager.generate_goals(...)`, which does not exist on the pinned `manager.py` — the method is
`goals(...)`. It also re-executed chart code that `manager.visualize(...)` had already executed and
then saved a figure itself, which would have graded a PNG LIDA never produced. Reading the pinned
`manager.py` (the "反直觉先查 BUG" rule applied before a paid dispatch) showed that `visualize`
returns executed `ChartExecutorResponse` objects with a base64 `raster` and a `savefig` method. The
generator now calls `goals(...)` to keep LIDA's Goal Explorer in the pipeline, overrides only the
question with the corpus's own ask, and writes the chart the executor actually rendered. Three
source-level red-first tests pin the method name, the single execution and the failure check, so a
future edit cannot silently revert to an imagined API.

## What the generation-side reading actually supports

The earlier plan treated the largest same-model generation bucket — `condition`, 61 questions and
3.98pp — as the place to recover the gap against MAC-SQL. Re-reading the census changes that plan.
`benchmarks.md` splits those 61 cases by where the missing value went:

| where the value is | cases | points |
| --- | --- | --- |
| same column, a different condition | 27 | 1.76pp |
| another column of the same table | 9 | 0.59pp |
| a column of another table | 3 | 0.20pp |
| no predicate of ours compares it | 2 | **0.13pp** |
| no literal in the atom at all | 16 | 1.04pp |
| the schema cannot place the column | 4 | 0.26pp |

Only **0.13pp** is the omission the bucket was named for; the largest part is a column we already
filter, with a different operator or value. A mechanism that "writes the missing condition again"
would add a filter to a statement that already has one in 43 of the 61 cases. The pre-registered
question-side gates fail the same budget test: the widest signal fires on 301 cases (2.0× the
10%-calls budget) and is wrong on 72% of them; the widest inside budget reaches 32 cases with a
2.09pp ceiling against a 2.93pp resolution — an effect that cannot be read as a gain even if every
repair succeeded. The gated audit was correctly not dispatched, saving about 12,300 calls.

So "close the gap by reproducing MAC-SQL's condition mechanism" is not supported by the evidence.
The measured facts are: the four priced components of their pipeline sum to about +0.4pp against a
2.68–4.90pp gap; a perfect selector over our candidate pool lands at 67.30%, still 0.59pp behind
their 67.89%; and every point above that ceiling must come from a statement our pool does not
contain. That is a generation-side and backbone question, and the two same-model runs in this guide
are the instrument for deciding it — not another unbuilt gate or a "stronger model" excuse.

## What is measured, and what remains a dispatch

Both workflows are dispatch-only because they spend money and cannot be authorised by a push. The
probe stage of the OpenSearch-SQL workflow has run green on the real runner; the `full` stage and
the LIDA judge run produce the comparable numbers and are dispatched through GitHub Actions with
the org secrets, never with a key in this repository. A reading that is not yet produced is not
claimed here.

**A measured cost fact from the first `full` dispatch (run `46262543033`, cancelled).** The run was
cancelled after 85 minutes, not because it hung but because its cost profile became clear from the
log: `make_emb.py` was building the BGE value index at `Batches: 729/2411 [34:47<1:18:53, 2.81s/it]`
— roughly **two hours of BGE encoding** for a 25-question subset. The reason is structural: their
`make_emb` encodes every text column of every database the subset touches, not just the rows the
questions need, and one of the subset's databases is large. That is a genuine cost of running
*their* pipeline rather than a defect in the adapter — substituting a cheaper index would no longer
be their method. The run was cancelled because a 25-question sample has an MDE near 29pp and cannot
read a 4–5pp difference anyway, so paying two hours of encoder time for an unreadable number is not
a trade worth making. The lesson recorded here: a comparable OpenSearch-SQL reading needs either a
full split (where the one-time index cost is amortised over 1,532 questions) or a subset restricted
to small databases; a small mixed-database subset is the worst cost-per-information case. No number
was produced by the cancelled run, and none is claimed.
