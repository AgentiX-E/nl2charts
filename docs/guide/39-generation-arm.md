# The generation arm: a model writes the chart program

## Why this guide exists

Until round 251 the chart half of this product answered a question in two steps: choose a chart type
from the question and the result set, then compile that decision into matplotlib source we control.
A model could be asked *which* chart to draw (the opt-in advisor, guide 32), but the program itself was
always ours.

The leading training-free competitor, `microsoft/lida`, works differently. Its `VizGenerator` sends a
data summary and a goal to a text model and asks for a **complete Python program**; its executor runs
that program and saves the figure. That is the generation side of the gap to the strongest systems,
and it had never been measured here. Guide 29 recorded the source audit and concluded there was no
landing point for it under a "zero LLM" rule. That rule was a Text2SQL cost discipline applied to a
Text2Viz path that explicitly allows models; round 251 revises it. This guide describes the mechanism
now shipped in `eval/text2vis/generate.ts` and `eval/text2vis/render-generated.ts`.

## What the arm does, in three steps

1. **Generate** (`bench:text2vis:generate`). For each scored corpus row the arm sends two messages:
   a constant system turn asking for a complete matplotlib program that ends in `plt.show()`, and a
   user turn carrying the question verbatim and the result-set CSV. The reply is read from a fenced
   Python block. The provider is injected, so the same command runs against a live endpoint on the
   runner and a recorded provider in CI.
2. **Render** (`bench:text2vis:render:generated`). Each generated program runs in the same
   `render_worker.py` the product's own compiler uses. The arm writes a `RenderReport` shaped exactly
   like the rule renderer's — same `String(index)` ids, same counters — so the judge does not need to
   know which arm drew the picture.
3. **Grade** (`bench:text2vis:judge` with `--render` pointed at the generated report). The existing
   vision judge scores the figures on the same grader, decode mode and row window used for the LIDA
   and advisor comparison, so the resulting verdicts pair row-for-row with those baselines.

## The allowlist: reproducing the mechanism, not the risk

LIDA calls `exec()` on the model's program. That is fine in a notebook and unacceptable on a runner
that holds organisation keys. Before any generated source reaches the worker this arm checks it:

- allowed imports: `matplotlib`, `pandas`, `numpy`, and modules beneath those roots;
- refused outright: `os`, `sys`, `subprocess`, `socket`, `requests`, `urllib`, `shutil`, `pathlib`,
  `pickle`, `ctypes`, and the calls `open`, `eval`, `exec`, `compile`, `__import__`, plus any dunder
  attribute access;
- a program that never calls `plt.show()` is refused, because it could not produce a figure.

A refusal is returned as a skip with a named reason. It never throws, so one bad reply cannot take the
reading down. On the render side a skip becomes a job that raises, which the worker books as a
*failure* — not a refusal. That distinction is load-bearing: the judge aligns a partial arm by
`rendered + failed`, so a skip counted as a refusal would make the entire artifact ungradable.

## Running it

```sh
# one dispatch on a GitHub runner with DEEPSEEK_API_KEY and ZHIPU_API_KEY org secrets
# Actions → text2vis-generate → Run workflow
# default limit 100 grades the same first-100-row window as the advisor pair
```

The workflow is dispatch-only, never on `push`: it spends a text call per row and a vision call per
drawn figure, and a number is a record rather than a test. The competitor is not re-run — its verdicts
are already committed — so a dispatch buys only our arm's readings.

## What this does not claim

- No SOTA claim. A reading is paired against the committed baseline before anything is adopted.
- No change to the default zero-model path. Generation is opt-in and off by default; the nine
  leaderboards and every published floor were taken with the rule renderer and stay byte-identical.
- No training or fine-tuning. The model is prompted, its program is statically checked, and the
  figure is rendered deterministically.

See [guide 29](29-lida-source-audit.md) for the source audit this revises and
[guide 33](33-alignment-guard-and-advisor-judge.md) for the advisor comparison this pairs against.
