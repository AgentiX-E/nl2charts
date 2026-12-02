# Reverse-ablation pricing of the generation arm

## Why this guide exists

[Guide 40](40-generation-readout.md) reads the generation arm's win: +3.57pp over LIDA, significant
under both denominators. The verdict's `next` line says what to do with a win — *run a reverse
ablation removing one mechanism at a time*. This guide explains what that means here, what can be
priced from the answer already bought, and what still needs a fresh paid run.

The arm has four removable mechanisms, each named after the LIDA part it came from:

| Mechanism | Where it lives | Removal |
|---|---|---|
| `goal` | the system turn's "write a brief plan, then a program" | drop the plan sentence |
| `data` | the verbatim CSV in the user turn | withhold the data block |
| `scaffold` | "full program, import-led, ends in `plt.show()`" | drop the scaffold contract |
| `guard` | the static allowlist before the sandbox | runtime, not a prompt change |

## Why the delta is read as action amount, not score

A single lever is worth 0.5–1pp on this instrument, whose MDE is 2.0 on the 0–10 correctness ruler.
Scored alone, every lever would read as noise — the same mistake that made one-at-a-time searches
under-count a five-module chain. The standing methodology is therefore: reproduce the whole machine,
remove one mechanism, and read the **action amount** — the fraction of rows the mechanism could have
touched — alongside the correctness delta. A lever with a large reach but a small delta is a
different finding from one with a small reach.

## What the committed r254 artifact already prices

The readout recomputes, from `eval/baseline/text2vis-generation-pair.json` and nothing else:

```bash
# Recomputes every offline-priceable quantity; calls no model and spends nothing.
pnpm bench:text2vis:generation-ablation
```

It reports two honest facts:

- **`guard` correctness action = 0.** The artifact records `verdictKinds {code: 100, skip: 0}`:
  every generated program passed the allowlist, so on this run the guard removed no correctness.
  Its safety value is real but qualitative, and is deliberately not converted into a score — a
  sandbox is not something a correctness point can outweigh.
- **Prompt-layer reach = 93 of 100.** `goal`, `data` and `scaffold` are in the prompt, and every one
  of the 93 rendered figures was produced under them. Their correctness deltas are reported as
  `requires dispatch`: the answer to "what if the model had no data / no plan / no scaffold" does not
  exist in an artifact where every row had all three.

The denominator matters. Reach is bounded by `rendered` (93), not `scored` (100), because a question
that never drew cannot carry a correctness delta. The full-window view keeps the 7 failed rows as
zero and is printed beside the reach.

## Reading the output

```
Reverse ablation — guard: 0 refusals / 100 programs (correctness action 0.00)
  goal      reaches 93 / 100 rendered rows
  data      reaches 93 / 100 rendered rows
  scaffold  reaches 93 / 100 rendered rows
  Δ goal      requires dispatch
  Δ data      requires dispatch
  Δ guard     0.00
  Δ scaffold  requires dispatch
  denominators: scored 100, rendered 93, full-window failed 7
```

`requires dispatch` is a result, not a gap in the table: it is the readout refusing to present an
unmeasured delta as measured. The three prompt-layer mechanisms need one paired, same-coordinate
dispatch each (same grader, decode, window and rows); the competitor is not re-run. `ablatePrompt`
produces the byte-exact variant prompt for each, so the dispatch tests the mechanism and nothing else.

## The interface a dispatch consumes

`ablatePrompt(question, data, removed)` removes exactly the named mechanisms and leaves every other
byte intact. It refuses to run when the base prompt's sentence has moved, so an edit to
`generate.ts` cannot silently turn a variant into a no-op that is still reported. `promptReach` and
`guardAction` are pure functions over a committed artifact; every claim above is recomputed by 31
red-first tests at 100/100/100/100 coverage, wired into `gate:all`.
