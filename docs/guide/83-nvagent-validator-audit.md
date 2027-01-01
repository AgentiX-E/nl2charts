# Guide 83 — nvAgent's Validator, read at the source and priced at zero calls on nvBench 2.0

Round 514 reads **nvAgent** (`geliang0114/nvAgent`, arXiv:2502.05036, pinned at commit
`a37209e675813a25241e83f2fe56a87657a49ef6`) at the source and asks one question of it: how much of
its mechanism — **a verifier that detects a defect and feeds it back for a repair round** — can be
priced on nvBench 2.0 before any model call is bought? The answer is a measured ceiling and a
registered candidate; no call was made and no number moved.

## What nvAgent actually is

The repository is a three-agent workflow over tabular data (`core/agents.py`, templates in
`core/const.py`):

| Agent | Code | What it does |
|---|---|---|
| **Processor** | `Processor.talk` (`agents.py:254`) | Loads the table's columns, types, unique values and a database description, then has the model extract the relevant tables/columns and an augmented explanation (`processor_template`). |
| **Composer** | `Composer.talk` (`agents.py:301`) | Plans a visual query language (VQL) statement from the filtered context: mark, encoding, aggregates, filters (`multiple_template` / `single_template`). |
| **Validator** | `Validator.talk` (`agents.py:1053`) | Translates the VQL to matplotlib code (`_translate` → `_translate_plus`), **executes it** (`_execute_python_code`), checks the captured error with `_is_need_refine` (`agents.py:1023`), and on error calls `_refine_vql` with the error text to rewrite the VQL for another round. `MAX_ROUND = 3` bounds the loop (`const.py:1`). |

Three details matter for a fair comparison:

1. **The feedback signal is a runtime error, not a judgement.** `_is_need_refine` flags only a
   non-empty stderr after filtering four known warning classes (`set_ticklabels`, `RuntimeWarning`,
   `Tight layout`, `FutureWarning`), plus a deterministic check that the VQL's selected column count
   matches the mark (`validate_select_order`). It never compares the rendered chart against the
   question.
2. **The evaluation corpus is VisEval, judged by a vision model.** `run_evaluate.py` renders
   matplotlib/seaborn output in Chrome (`webdriver`) and scores it with `gpt-4o-mini` as an MLLM
   judge (`viseval/evaluate.py`). nvBench 2.0 (this repository's Text2Viz corpus) compares
   **Vega-Lite fragments** — fields, aggregates, filters, transforms — by F1@3, with no renderer and
   no vision judge in the loop.
3. **The repair is a second model call on the same artifact.** The Validator's retry re-plans the
   VQL (not the code) with the error text in the prompt; there is no deterministic correction step.

So "nvAgent's number" cannot be placed on the nvBench 2.0 leaderboard: different corpus, different
output artifact, different judge. What transfers is the **mechanism**, and the mechanism has a
precise zero-call price on our side.

## The zero-call price: `eval/nvbench2/feedback-probe.ts`

`verifyChart` (`core/verify.ts`) is this repository's deterministic verifier: it checks the mark,
the channel shapes, the schema columns, channel/type compatibility, the aggregate vocabulary and
position, duplicate fields and the question's lexical grounding, and returns hard (`E_*`) and
warning (`W_*`) codes plus deterministic fixes. `feedback-probe.ts` runs it over the top-3
predictions of the two frozen dev arms (`readings/506-nvbench/artifacts/chat-dev.json.gz` and
`reasoner-dev.json.gz`, the artifacts whose readings are 31.96 / 34.92 F1@3) and reports:

- the code distribution and how many predictions are hard-error, warning-only, clean or
  unparseable;
- what each trigger rule would fire on — `anyHard`, `allHard`, `anyCode`, `allCode` — with **hits
  and misses side by side**, so a trigger that also fires on correct charts cannot be mistaken for
  a detector of wrong ones;
- the deterministic repair ceiling: apply the verifier's own `replace-field` / `drop-channel`
  fixes and check whether any repaired chart matches a gold;
- the misses no verifier code touches (`invisibleMisses`), i.e. the share of the residual a
  feedback round can never trigger on.

```bash
pnpm bench:nvbench2:feedback-probe --arm chat-dev=<chat-dev.json.gz> --arm reasoner-dev=<reasoner-dev.json.gz> --out <report.json>
```

The numbers on the frozen dev arms (750 questions each):

| quantity | chat-dev | reasoner-dev |
|---|---:|---:|
| hits / misses | 391 / 359 | 426 / 324 |
| top-3 predictions | 2,132 | 1,612 |
| hard-error / warning-only / clean / unparseable | 497 / 923 / 712 / 0 | 428 / 627 / 557 / 0 |
| trigger `anyHard` (hits / misses, misses pp) | 106 / 108 — **14.40pp** | 103 / 74 — **9.87pp** |
| trigger `allHard` | 80 / 59 — 7.87pp | 91 / 45 — 6.00pp |
| trigger `anyCode` | 324 / 302 — 40.27pp | 277 / 199 — 26.53pp |
| trigger `allCode` | 182 / 150 — 20.00pp | 209 / 143 — 19.07pp |
| deterministic repair (questions with a fix → recovered) | 283 → **4** (0.53pp) | 178 → **5** (0.67pp) |
| validator-invisible misses | 55 (7.33pp) | 113 (15.07pp) |

Codes across all top-3 predictions:

| code | chat-dev | reasoner-dev |
|---|---:|---:|
| `W_UNGROUNDED` | 1,228 | 911 |
| `E_AGG_ILLEGAL` | 426 | 395 |
| `W_FILTER_UNGROUNDED` | 95 | 93 |
| `E_TYPE_CHANNEL` | 78 | 50 |
| `E_DUPLICATE_FIELD` | 33 | 0 |
| `W_AGG_UNGROUNDED` | 24 | 20 |

## What the price says

1. **The hard-error trigger is not a wrong-chart detector.** `anyHard` fires on 106 hits and 108
   misses on chat-dev, and 103 hits and 74 misses on reasoner-dev — almost a coin flip on chat and
   worse on reasoner. A repair round keyed on it would rewrite roughly as many correct charts as
   wrong ones.
2. **The warning tier is already priced and closed.** `anyCode` is dominated by `W_UNGROUNDED`
   (lexical grounding), and the GVS selector already carries grounding features and a semantic
   tier; rounds 505–513 closed the candidate-feature and axis-family levers below the +2.0pp dev
   bar. A feedback trigger built on warnings is the same signal in a new coat.
3. **The deterministic part is nearly empty.** Applying every `replace-field` / `drop-channel` fix
   verbatim recovers 4 and 5 questions (0.53pp / 0.67pp) — far below the 15 net wins a +2.0pp bar
   on 750 questions demands.
4. **A visible semantic residual exists.** 55 (chat) and 113 (reasoner) missed questions have three
   parseable, code-free predictions — semantically wrong but formally valid. No schema validator,
   execution feedback or nvAgent-style loop can trigger on these; they are the same residual the
   GVS rounds found.
5. **The hard-error ceiling is real but noisy.** If a single repair call fixed every `anyHard`
   miss and left every hit untouched, the gain is bounded by 108 net wins (14.40pp) on chat-dev
   and 74 (9.87pp) on reasoner-dev. That is the only ceiling above the bar, and it is a ceiling
   with an explicit caveat (the trigger fires on ~100 hits per arm).

## Registered, not dispatched

`eval/prearms/designs.json` records the candidate `nvagent-validator-feedback` (aliases
`nvagent-feedback-repair`, `validator-feedback-repair`) as `ready-for-approval` with every approval
flag false, so the decision stays `awaiting-approval` and nothing is dispatchable:

- **benchmark**: `nvbench2-dev`, F1@3 on 750 questions, +2.0pp bar (15 net wins), alpha 0.05;
- **zero-call ceiling**: 108 net wins (chat-dev `anyHard` reach; reasoner 74);
- **cost basis**: measured from the frozen chat-dev arm bill (CNY 2.826358 for 750 one-call
  questions) scaled by the 214/750 trigger share: projected CNY 0.8065, ceiling CNY 1.21. The
  reasoner arm bill (CNY 19.718296) scales to projected CNY 4.65, ceiling CNY 6.98 — a paid
  dispatch is chat-only at this budget.

The guide, the probe and the register entry are the whole round. No model call, CNY 0, no shipped
default or published reading changed.

## Round 519 update — the probe after the heat-map colour-count fix

The table above is the round-514 reading under the verifier of that time. Round 519 fixed
`verifyChart`, which had refused a heat map's `color: {aggregate: "count"}` as `E_AGG_ILLEGAL`
(459 of 2,321 dev golds); re-running the same probe on the same frozen arms now reads:

| quantity | chat-dev | reasoner-dev |
|---|---:|---:|
| hard-error / warning-only / clean / unparseable | 139 / 1,157 / 836 / 0 | 73 / 881 / 658 / 0 |
| trigger `anyHard` (hits / misses, misses pp) | 27 / 77 — 10.27pp | 12 / 44 — 5.87pp |
| trigger `allHard` | 0 / 15 — 2.00pp | 0 / 15 — 2.00pp |
| trigger `anyCode` | 307 / 293 — 39.07pp | 257 / 194 — 25.87pp |
| trigger `allCode` | 151 / 129 — 17.20pp | 175 / 132 — 17.60pp |
| deterministic repair (questions with a fix to recovered) | 283 -> 4 (0.53pp) | 178 -> 5 (0.67pp) |
| validator-invisible misses | 64 (8.53pp) | 118 (15.73pp) |

`E_AGG_ILLEGAL` falls from 426 / 395 to 68 / 40; the registered `nvagent-validator-feedback`
candidate was already closed in round 515 on its repair arm's measured failure, so the corrected
probe does not reopen it. Guide 86 records the full fix and its replay effect.
