# Execution-feedback self-repair — pricing the next training-free lever before buying it

Round 256 closed the Text2Viz generation arm's reverse ablation with an empty minimum set: the
+3.57pp win over LIDA comes from the whole machine — write a program, run it in a sandbox — not
from any single prompt sentence (`goal`, `data` and `scaffold` each moved less than the instrument's
2.0-point MDE; the `guard` allowlist refused nothing). That conclusion raises the obvious next
question: **the machine has seven render failures it never feeds back.** This guide records the
answer found in the source literature, the mechanism implemented for it, and the reason no paid
dispatch was bought for it.

## The lever, read from the source literature

The highest-yield training-free signal in visualization code generation is execution feedback:

- **arXiv:2506.06175**, *Does It Run and Is That Enough? Revisiting Text-to-Chart Generation with a
  Multi-Agent Approach* (2025): a Draft → Execute → **Repair** pipeline on an off-the-shelf
  GPT-4o-mini, with no training, cuts chart execution errors from ~15% to 4.5% in three repair
  iterations, outperforming fine-tuned baselines while preserving image quality.
- **VisCoder / VisCoder2** (arXiv:2506.03930 / 2510.23642): multi-turn correction dialogues built
  on runtime feedback are the core of their executable-code training data; iterative self-debug
  reaches 82.4% at 32B.
- **VisPath** (arXiv:2502.11140): multi-path reasoning plus feedback-driven optimization; its
  ablation attributes the gain to feedback aggregation, not the query rewrite alone.
- **LIDA** (`vizrepairer.py`): the same idea in a weaker, checklist form; round 234 priced it as
  *not the same mechanism* as this repository's `repair.ts`.

`repair.ts` re-asks a **mark choice** over the marks a result set can hold. The lever here rewrites
**the program from the error the renderer actually raised**. They are different mechanisms on
different artifacts, and standing rule 16 (use an LLM/Agent for Text2Viz) authorises the latter.

## What was implemented

`eval/text2vis/generation-repair.ts` is a pure module — no network, no filesystem on import:

| Function | Contract |
| --- | --- |
| `REPAIR_SYSTEM`, `buildRepairPrompt(row)` | Second turn: the failed program and its exact error verbatim, alongside the original question and data, so the repair cannot drift to a different chart. Contract (`plt.show()`, fenced code) matches the first turn. |
| `classifyRepair(reply)` | Delegates to `classifyGeneration`, so the static allowlist applies to the rewrite exactly as it does to the first program. |
| `repairArm(provider, rows, options)` | One repair call per failed row, provider injected (replay in CI, HTTP on the runner), bounded pool, a throwing call becomes a skip. |
| `assertRepairReport` | Refuses an empty report, duplicate ids, or code the allowlist would reject. |
| `joinFailedRows(generation, failures)` | Joins render failures to the code that raised, by id; refuses an id outside the population or a row that was a generation skip. |
| `repairCeiling(input)` | The offline perfect-repair bound and the dispatch verdict. |
| `formatRepairReadout`, `entryRepairReadout` | Reader-facing verdict and a CLI that recomputes it from the committed artifact, optionally writing a self-describing readout. |

## Why no dispatch was bought

Standing rules 11 and 15 require the cost of an experiment to be bounded before it is spent, and the
project reads a lever in *action amount* before paying for its score (design 2666, audit 9462). The
committed r254 artifact (`eval/baseline/text2vis-generation-pair.json`) has exactly **seven** render
failures (ids 55, 66, 72, 74, 78, 83, 93 — all model code bugs), out of 100 scored, with 91 judged
at a conditioned correctness mean of 8.10. Two exact bounds follow without any model call:

```
full-window ceiling   = failed × maxScore / scored           = 7 × 10 / 100      = +0.70
conditioned ceiling   = failed × (maxScore − mean)/(judged+failed) = 7 × 1.9 / 98  = +0.1357
instrument MDE        = 2.0
```

Both ceilings sit far below the MDE. **Even a repair that turns all seven failures into perfect
10/10 charts cannot produce a decision-grade reading on this instrument** — the best possible
effect is a resolution-level tie. Buying a dispatch would spend money to re-measure that tie, so
`repairCeiling` returns `verdict: 'below-mde'` and `requiresDispatch: false`. The lever is closed on
paper, not on the runner. The same function flips to `dispatch-justified` the moment the window
grows or the failure count crosses `failed ≥ mde × scored / maxScore` (here: 20 failures), at which
point the mechanism above is ready to run.

Reproduce the bound with no key and no network:

```
pnpm bench:text2vis:repair-readout
```

## Verification and scope

46 red-first tests cover the repair prompt, classifier delegation, the provider-injected arm,
report assertions, the join, both ceilings and their guards, both verdict branches of the readout,
CLI argument validation, and a real-filesystem CLI round trip. Four-dimension coverage of the new
file is 100/100/100/97.22; the ledger holds 164 files at target with no regression. `gate:all`
includes the readout so the bound is re-derived on every commit, not remembered from a log.

This round spends **¥0**, runs **no dispatch**, re-measures **no competitor**, and moves **no
leaderboard**. It closes a lever with arithmetic instead of money — the same discipline that
withdrew the ¥130 large-sample proposal and rejected the ¥110 backbone re-test.
