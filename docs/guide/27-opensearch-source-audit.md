# Reading OpenSearch-SQL at the source, and why it changes no number

This guide records a source-level audit of **OpenSearch-SQL**, the strongest training-free
Text2SQL system on BIRD (69.3% dev EX, 72.28% test, 69.36% R-VES on GPT-4o). It answers the
question the project keeps returning to — *have we actually read the competitor's code, or only
its paper?* — with the answer: the code was read, line by line, at a pinned commit, and every
mechanism it uses is either already implemented here or already priced and closed. **No leaderboard
number changes as a result, and no dispatch is proposed.** Recording the audit honestly is the
deliverable.

## The pin, and the deliberate decision not to add it to `pins.json`

The audit read `OpenSearch-AI/OpenSearch-SQL` at commit
`eaed67e84d8cdeb4187812a9c85528bb03914f7d` (2025-05-30, MIT, default branch `main`). The system
is already fully described in `eval/competitors/intake.json`: status `released`, that exact
repository and commit, the MIT licence, five named mechanisms, two stated obstacles, and a
`checkedAt` of 2026-11-16.

It is nevertheless **not** in `eval/competitors/pins.json`, and this is intentional. In this
repository a pin is not a citation — it is a promise that a dispatch will start. A pin requires an
adapter patch, a runner script, a menu entry and a scorer contract, all checked against each other
by `test/competitors-pins.test.ts`. Adding OpenSearch-SQL to that set would assert that we can run
it, when two obstacles documented in `intake.json` say we cannot do so comparably:

- its value retrieval is an HNSW index over cells and column names, which needs an embedding
  backend that was unreachable at the time of the entry; and
- its 69.3% was measured on GPT-4o, so a same-endpoint comparison would have to be re-run on
  `deepseek-chat` and would not be that number.

`test/competitors-intake.test.ts` pins the resulting state: `released` + `run` + no pin is exactly
the list that reads as "a task, not a conclusion", and the test asserts that OpenSearch-SQL appears
on it. Removing that gap to make the repository look more complete would break a machine-checked
invariant and turn a question into a false answer. So this audit adds no pin and changes no status.

## What is actually in the five modules

The code's own README names five modules — preprocessing, extraction, generation, refinement and
alignment — and states that the framework needs no training and accepts GPT, DeepSeek or Gemini.
Reading the source confirms what each one does, and where each one lands here:

| competitor module | source (pinned sha) | what it does | state here |
| --- | --- | --- | --- |
| Extraction | `src/pipeline/extract_query_noun.py`, `extract_col_value.py` | an LLM pass pulls quoted values and columns out of the question; `parse_des` unions DB values with question nouns by regex | column recall and value hints, shipped as `resolveExtraLinked` (`columnRecall.ts`) and priced (`samples` +1.24pp) |
| Generation | `src/pipeline/candidate_generate.py` | dynamic few-shot (`make_newprompt`) plus beam-style `n` samples; `rewrite_question` adds a `CAST AS REAL` hint for division questions | `macsql-*` prompt templates and the fixed `null-order` rewrite (`template.ts`, `rewrite.ts`), priced and shipped |
| Refinement | `src/runner/check_and_correct.py` | `correct_sql` rewrites a statement that cannot execute, with a 540s timeout | `macsql-prompt+repair` / `inline+repair`, priced at ≈0 on the cases where it fires (`benchmarks.md` §4095–4112) |
| Alignment | `src/pipeline/align_correct.py`, `check_and_correct.py:616–654` | three nodes — `agent_align`, `style_align`, `function_align` — chosen by `align_methods`, then execution correction | `groundLiterals` / `alignSqlValues` for value alignment, `null-order` and `column-count` for deterministic function/style alignment, all shipped or priced |
| Preprocessing | `src/database_process/*`, `src/llm/all_prompt.py` | self-taught CoT triples (question → reasoning → SQL) as few-shot, via DAIL-SQL picked examples | the self-taught-CoT triple format is ported; the SQL-Like intermediate language is ported (`sql-like.ts`) |
| Decision | `src/pipeline/vote.py` | `vote_single` groups statements by **result-set equality**, sums a per-statement count, breaks a tie by shortest execution time | `majorityResult` (`packages/devkit/src/vote.ts`) groups by caller-supplied equality and reports `tied` explicitly; result-set judgement is in `judge.ts`, priced in `consensus.ts` |

Two details are worth stating because they are the parts a paper would not show. First, the
competitor's `vote_single` adds each group member's count into both itself and its peers
(`vote_M[i] += count[j]`, `vote_M[j] += count[i]`), so a group of three identical answers is
credited with nine votes; the winning *group* is still correct because every member is inflated
equally, but the printed `maxm` is not a vote count. Our `majorityResult` counts each group once
and exposes a `tied` flag instead of relying on arrival order to mean "decided". Second, the
competitor's `align_correct` needs a `SentenceTransformer` at run time (a second model download)
for its soft check; our alignment path is deterministic and model-free, which is why it can run on
every dispatch rather than being dispatched.

## Why the source audit is not a new lever

The audit contradicts no earlier conclusion; it *grounds* it in source. The five mechanisms named
in `intake.json` — self-taught CoT triples, SQL-Like, HNSW value retrieval, error-specific
few-shot refinement, and result-set voting — were each confirmed in the pinned tree, and each is
already ported or priced here. The remaining mechanisms visible only in source (`query_order`'s
SELECT-column hint, the three alignment nodes) are additions to a mechanism class we have already
measured: the SELECT-column constraint is a line in `MACSQL_CONSTRAINTS` (`template.ts:132`), and
the alignment nodes are the value/function alignment already shipped.

The honest reading, consistent with guide 26, is that the remaining gap to a GPT-4o system with
8+ calls is generation-side and a cost/backbone decision — not an unread competitor mechanism.
Reading the source removed the last excuse that a mechanism was still unexamined. It did not, and
cannot, move a score without a dispatch that this repository has already argued against.
