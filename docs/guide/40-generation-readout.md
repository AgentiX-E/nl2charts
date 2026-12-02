# Reading the generation arm: two denominators and one pre-registered verdict

## Why this guide exists

[Guide 39](39-generation-arm.md) describes how the generation arm produces a figure. This guide
explains how its number is read — because a correctness mean alone can tell you two different things,
and one of them flatters the arm that drew fewer pictures.

The rule was fixed in the internal project record **before** the paid dispatch that produced the
number: pair the generation arm against the committed LIDA (4.53) and advisor (4.04) baselines on the
same grader, decode mode and first-100 window, with a paired t and an exact McNemar. Three mutually
exclusive outcomes — a significant win, a resolution-level tie, or a significant loss — and the
reading is taken once, without tuning the criterion to the result.

## The two denominators

| Denominator | What it counts | Question it answers |
|---|---|---|
| **Conditioned** | Only rows the judge actually graded | On a question both arms drew, which figure is more correct? |
| **Full-window** | Every question in the 100-row window; a failed row scores zero | If a user asks any of these questions, how often do we get a figure that is right? |

A generation arm can fail to draw a row (a refused reply, a program that raises, a missing module on
the runner). Conditioned drops those rows so the pair is fair; full-window keeps them as zeros so the
product-facing number is honest. Both are computed; a win must hold under both.

## Running the readout

```bash
# Recomputes every statistic from the committed artifact; calls no model and spends nothing.
pnpm bench:text2vis:generation-readout
```

The tool reads `eval/baseline/text2vis-generation-pair.json`, which stores the four arms' verdicts,
the instrument, and the cost of the reading. It prints:

```
conditioned means  : generation 8.10 / LIDA 4.53 / advisor 4.04 / rule 1.82
gen - LIDA         n= 87  diff=  3.57  t=  6.05
McNemar gen>LIDA   : 35 : 4 (p=0.000000)
full-window means  : generation 7.37 / LIDA 4.26 (failed rows = 0)
gen - LIDA (full)  n=100  diff=  3.11  t=  5.51
verdict            : main-line / main-line / main-line
```

No number is copied from a log: the artifact holds per-row verdicts, and the tool recomputes the
means, the paired differences, the McNemar p-values and the verdict every time. The same command runs
inside `gate:all`, so a drift between the artifact and the criterion is a failing gate, not a stale
claim in a document.

## The criterion

`arbitrate` applies two gates before allowing a directional claim:

1. **Significance** — McNemar `p < 0.05` over the rows both arms graded as good charts (score ≥ 8).
2. **MDE** — the paired correctness difference must be at least 2.0 points on the 0–10 ruler.
   A significant but sub-MDE effect is a tie: a large sample can detect a difference too small to
   act on.

Both gates open and the difference is positive → `main-line`, with a reverse ablation as the next
step. Both open and negative → `closed-lever`, not adopted. Otherwise → `tie`, a resolution-level
form difference registered without moving the main line.

## What the first reading says

The dispatch on `1f294ec` (`46898860340`) generated 100/100 rows, rendered 93 and graded 91 on the
same `zhipu/glm-4.6v` default-decode instrument as the baselines. Generation scored **8.10**
conditioned and **7.37** full-window, beating LIDA (4.53 / 4.26), advisor (4.04) and rule (1.82)
on every comparison, each significant and above the MDE. The verdict is `main-line` in all three
comparisons. Cost: ¥0.3678 for 100 generated and graded rows.

This is a mechanism result, not a leaderboard claim. The default zero-LLM chart path is unchanged,
the published floors are untouched, and the training-based leaderboard leader is not in scope. The
pre-registered next step is a reverse ablation that removes one mechanism at a time to price each
one's contribution before any opt-in product path is considered.
