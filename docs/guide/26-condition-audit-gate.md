# Gating the condition audit — and reading its report honestly

A recurring question in this project is why the same-model MAC-SQL pipeline scores 67.89% EX
against our 62.99% on BIRD dev — a 4.90pp gap, p=3.4e-6, measured in one harness, on one model,
in one two-hour window (`benchmarks.md` §4184). The natural next question is which of the
competitor's mechanisms buys that gap, so that it can be reproduced. This guide records what the
repository actually established about that question, and one real reporting bug it fixed on the
way — because the honest answer is that **every mechanism the gap was attributed to is already
priced and closed**, and re-dispatching any of them would be the recall hint's null again.

## The gap is generation-side, and its named lever is already closed

The paired readout (`benchmarks.md` §3934–3954) splits the 4.84pp into:

| bucket | size | state here |
| --- | --- | --- |
| correct statement was in our pool but not selected | 1.81pp | selection layer, inside run resolution |
| a `condition` none of our four candidates wrote | 28/48 generation wins (5.65pp gross) | `I-45`, closed as negative |
| a missing value | 6/48 | value lever priced twice (`samples` +1.24pp, oracle ceiling +2.82pp) |

The two prompt shapes sampled twice are not a sampling shortfall, so more candidates of the same
shape buy nothing. The largest gross bucket — a filter condition the question implies and the
prompt never forces — is `I-45`. It was registered with a pre-declared criterion and then closed:
on 61 `condition` cases only 2 (0.13pp) were a genuine gap, and the gate audit did not dispatch
(technical design §80, §16926). The net 1.81pp sits inside the run's own 5.42pp resolution, so no
bucket can be priced as a win from that artifact.

The competitor's **refiner**, the other obvious candidate, is also closed: its apparent −4.22pp
on a 26-question narrow split was a small-sample artifact and was retracted; on the full
1,532-question split it is +14.40pp, but it fires only on the 7% of questions whose first
statement failed to execute and says nothing about the other 93% (`benchmarks.md` §4095–4112).
The mechanism is a *second attempt after failure*, and the repository already ships that as
`macsql-prompt+repair` and prices `inline+repair` at ≈0. The column-recall, SQL-Like, value-alignment
and post-hoc alignment mechanisms are likewise all reproduced and priced (guides 20–25).

The conclusion is not "reproduce harder". It is that within a **training-free, low-cost,
single-backend** stack, the mechanisms the field's own numbers agree about have been built and
measured, and the remaining gap to a GPT-4o system with 8+ calls is the generation engine itself —
a cost/backbone decision, not another unbuilt lever. This is why the round-230 and round-231
planning stopped proposing paid "reproduce X" arms: they would re-measure a closed mechanism.

## The condition-audit gate, and the reporting bug

`eval/bird/condition-gate.ts` still has a job: if a future audit is ever worth pricing, a gate
must be chosen from inputs available *before* the call — the question, the arm's statement and the
schema — and never from the gold label. It scores six candidate gates against three registered
bars (precision ≥ 0.50, recall ≥ 0.40, fires on ≤ 25% of the corpus). Its central invariant is
that a gate cannot read the label it is scored against; `gateInputs` deliberately omits `missing`
and `stated`, and a unit test pins that absence.

Round 231 found a real defect in the *report* of that gate. `worstFold` is the smallest
per-database precision among folds that actually fired. Its reduction was seeded with `1`, so a
gate that **never fired on any fold** — a gate with precision 0.0% — printed `worst db 100.0%` in
the table. A reader would see a gate that never engaged advertised as perfect on every corpus,
beside a precision of zero. This is the kind of false reading the gate tool exists to prevent.

The fix seeds the reduction from the first real fold and returns `0` when no fold fired. `clears`
does not read `worstFold`, so the three bars and every verdict are unchanged; only the honesty of
the table changes. Two red-first tests pin it: `scoreGate` returns `worstFold === 0` for a
never-firing gate, and `reportLines` never prints `100.0%` in that gate's row. All four coverage
dimensions stay above 95% and `gate:all` is green.

## What this means for the SOTA path

Recording a closed mechanism is not the same as closing the SOTA gap. The honest position after
this round is: the information-side and mechanism-side levers are exhausted and measured; the
remaining 12.56pp to AskData (GPT-4o, 8+ calls, training-free) is a generation-side and cost-budget
question. Any future dispatch should either (a) price a *genuinely unmeasured* generation-side
mechanism with a pre-registered criterion, or (b) be declined as a re-measurement. This guide is
the argument for declining.
