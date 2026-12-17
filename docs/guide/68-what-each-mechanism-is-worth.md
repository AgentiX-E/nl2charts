# What each mechanism is worth

This repository publishes one number and then asks a reader to trust eleven decisions that produced
it. This guide is about the second thing: a command that takes the pool readings the benchmark has
already paid for and prints what each mechanism added, with the size of the step and the size of the
noise it has to clear.

```
pnpm bench:graph:ladder
```

No model is called and nothing is re-run. It reads `eval/graph/real-metrics.json` — the ledger of
paid readings — and refuses to print a table its input cannot support.

## A rung is a code state, not a headline

The ladder is six arms in the order the code grew:

| rung | what the name claims |
|---|---|
| `llm` | no rewrite at all |
| `llm-link` | arrow repair, identifier trim, the store's own vocabulary |
| `llm-link-exemplar` | three worked examples, unmasked |
| `llm-link-exemplar-mask` | those examples renamed so they can cross a schema |
| `llm-link-exemplar-mask-resolve` | literals fitted to the column's convention |
| `llm-link-exemplar-mask-resolve-retry` | a second turn after an empty answer |
| `llm-link-exemplar-mask-resolve-retry-arrow` | a directional probe before that turn |

The order is by construction, not by score. A rung that read *lower* than the one below it stays
where it is and the table prints the decline with its sign: a mechanism that costs accuracy is a
finding, and a table sorted by EX would hide the only row worth arguing about.

## The step is computed from the switches, not from the name

Each arm resolves to thirteen switches (`armOptionsOf`), and the tool diffs the switch tables of two
consecutive rungs. So a step that changes three things prints three things:

```
llm → llm-link   repair, trimIdentifiers, linkValues
```

That is not a name being modest — it is the true size of the step, and it is the reason no pool
reading can attribute the vocabulary's contribution on its own: `llm-repair` and `llm-trim` exist as
arms and have never been read over the pool. A table that printed "link" there would be attributing
three mechanisms to the one named in the arm.

The four rungs above it change one switch each — `shots`, `maskedExamples`, `resolveValues`,
`emptyRetry` — which is what makes their deltas readable as the mechanism's own.

## What the table refuses

- **Two denominators.** A rung read over 2,348 questions and one read over 390 are two pieces of
  evidence about two pools; subtracting them is how a shard reading becomes a pool claim.
- **Two sample counts.** A one-pass run beside a three-pass one is a different reading of the same
  arm, not a rung of the same ladder.
- **Two example counts, or two models.** The model is the largest single term in this benchmark, so
  it cannot be the thing that varies inside one table.
- **Two readings at the widest denominator that disagree.** The pool is one number; when two entries
  claim it with different rates, the tool refuses rather than picking one by file order.
- **A hole.** A rung with no pooled reading is printed as `no reading`, and the step above it is
  priced against the last rung that *was* read, with the switches it spans printed on both rows.
  Skipping the hole would price a two-switch step as a one-switch step.
- **A rung this corpus cannot read.** That is a different fact from a hole, and the ledger states it
  under `blocked`, with the run that measured the refusal. It is not counted among the holes, and
  `--strict` does not fail on it: there is nothing a dispatch could buy. Round 330's attempt to fill
  the last hole is the case — see below.

## Points and noise are two different columns, and one of them is a bound

`σ` is the two-proportion standard error with the pooled estimate, computed from the rates the
artifact carries. It is an **unpaired** bound, and it is labelled that way wherever it is printed,
because the artifact keeps rates and not per-question vectors.

The readings are in fact paired: both runs answered the same questions. That matters enormously at
this denominator. The last step of the ladder — the empty-result turn — is **+1.66pp on 2,348
questions**, which is:

| reading | value |
|---|---:|
| as two independent samples | 1.42σ |
| as a paired count (60 won, 21 lost, against the rung below) | p = 1.7 × 10⁻⁵ |

Both are true and they answer different questions. The unpaired column answers "would another sample
of questions separate these two rates"; the paired count answers "did the change flip questions in
one direction", which is the question a promotion gate has to ask. So a reading that records its
paired count carries it as a field — and a reading that answered two questions at once carries both:

```json
"paired": [
  { "against": "pooled-resolve", "won": 60, "lost": 21 },
  { "against": "pooled-retry",   "won": 38, "lost": 38 }
]
```

— and the table prints the exact McNemar p beside the unpaired σ. The count names the entry it was
taken against rather than relying on position, because a count interpreted by where a rung sits
becomes a wrong comparison the moment the ladder changes. `test/graph-real-metrics.test.ts` requires
that every reference resolves — through `readings` or through `superseded` — that the list holds no
duplicate entry, and that the sentence in the reading's note agrees with each count.

## The count is a command, not a division done by hand

`eval/graph/merge.ts --against <dir> --against-name <entry>` pairs this dispatch's shard artifacts
against another run's, question by question, and prints:

```
paired             60 won, 21 lost of 2348 questions against pooled-resolve, exact McNemar p = 1.7e-5
```

`--paired-out` writes the same numbers as JSON, which is what goes into the ledger. The three
refusals are the ones that would make the count about something else: a question on one side and not
the other (two samples, not one), a question scored twice on either side (one question counted as two
flips), and a pair read at different pass counts (a test of the schedule).

The workflow exposes it as two dispatch inputs, `againstRun` and `againstName`, so a reading that
follows another can be paired without anyone downloading two zips.

## Three columns, because a step can be a gain on one and a loss on another

The gate exists because "EX up, executable down" is the shape of a bad promotion. A table that priced
only EX would leave the reader to subtract the other two columns by hand, so the tool prints them:

```
steps by column — unpaired σ, the same bound as above; no paired count exists for these two
| step | Δ EX | Δ PSJS | Δ exec |
|---|---:|---:|---:|
| maskedExamples, shots | +9.28pp (7.13σ) | +1.73pp (1.58σ) | -0.04pp (0.16σ) |
| resolveValues | +1.96pp (1.63σ) | +2.39pp (2.31σ) | +0.17pp (0.73σ) |
| emptyRetry | +1.66pp (1.42σ) | +1.74pp (1.79σ) | -0.05pp (0.21σ) |
```

Three things in that table are worth saying out loud.

**The executable column never moves significantly.** Its three steps are 0.16σ, 0.73σ and 0.21σ — the
gate's third column is not a cost of these mechanisms, it is a column this pool cannot resolve at
2,348 questions. That is exactly what round 329 argued from the code (the turn cannot touch the
statement the column measures) and it is now visible as arithmetic.

**`resolveValues` is the only step that improves all three columns.** +1.96pp EX, +2.39pp PSJS,
+0.17pp executable. It is also the only step whose paired count (67/21, p = 9.2e-7) clears its
unpaired bound by a wide margin.

**There is no paired count on the two secondary columns**, and the table says so rather than leaving
the reader to assume one exists. The artifact keeps a rate per column, not a per-question vector for
each of them, so these are the same unpaired bound as the σ column above — a conservative one.

## The hole that turned out not to be a hole

Two rungs have never carried a pooled reading, and the table printed both as `no reading` — which
reads like "not measured yet". Round 330 dispatched the second one, `llm-link-exemplar`, over all
seven graphs, and every graph refused within ninety seconds:

```
the exemplar index has no example for graph company, so every question would be asked without one;
the index covers art, biology, soccer, terrorist_attack
```

That is `eval/graph/real.ts` computing **reach** over the corpus before the first model call. An
unmasked example block is retrieved from the question's own schema; the train split covers art,
biology, soccer and terrorist_attack, the released test split covers movie, politics,
fictional_character, geography, company, nba and flight_accident, and the two sets are disjoint. Reach
is zero, and an arm whose retriever reaches no question is `llm-link` with a longer prompt path — the
reading it would produce is a reading of the wrong arm, so the runner refuses rather than buying 2,348
answers to a question nobody asked.

So the rung is not unmeasured. It is **unmeasurable on this corpus**, and the two are worth different
sentences: one invites a purchase, the other forbids it. The ledger names it under `blocked` with the
run that measured the refusal, and the table prints:

```
blocked: llm-link-exemplar — the unmasked block retrieves examples from the question's own schema,
and the released split covers no schema the train split has — all seven graphs refused before the
first call (run 48714114402)
```

The rung stays on the ladder rather than being deleted, because the switch it carries is the first
half of the step to the masked arm. `maskedExamples` is the mechanism that makes a cross-schema
example safe — that is what the mask is for — so it cannot be priced apart from the example count it
enables: the step from `llm-link` to the mask rung adds **two** mechanisms, and the table says so by
printing `shots` on the blocked row and `maskedExamples` on the row below it. A table that dropped the
blocked rung would print one switch over a two-switch step, which is the error this file exists to
prevent.

## A count belongs to the artifact it was taken over, not to the arm

Round 330 produced the clearest case in the ledger. The quoting repair landed on top of the
empty-result turn, and the arm was re-read: the same 1,899 of 2,348 questions, the same +39 net over
`resolve`, and **different flips**. Against `resolve` the artifact that carries the repair reads
**60 won, 21 lost**; the artifact before it read **68 won, 29 lost**. Both are +39. The eight
questions that moved in each direction are the repair.

So the entry names two counts, and the ladder prints both:

```
| llm-link-exemplar-mask-resolve | resolveValues | 79.22% | … | +1.96pp | 1.63 | 67/21, p = 9.2e-7 |
| …-resolve-retry               | emptyRetry    | 80.88% | … | +1.66pp | 1.42 | 60/21, p = 1.7e-5 |

re-read: pooled-quoting-330 against pooled-retry — 38 won, 38 lost, exact McNemar p = 1.0e+0
(the same arm, so this is a re-reading rather than a step)
```

The step column gets the count that names the rung above. The other one is printed underneath and
labelled for what it is — the arm measured against itself, which is the only number that says the
repair moved the third column and nothing else. To know which of the two it is, the table resolves the
arm of the entry a count names **through `superseded`**: a re-read always points at the reading it
replaced, and that entry is by definition no longer on the ladder. A key that resolves to nothing is
printed as "not the rung above" rather than being called a re-read, because guessing would credit the
rung with a comparison nobody made.

## The counts add along the ladder

That property is testable, and it is what makes the numbers a decomposition rather than three
anecdotes. Pairing this artifact directly against `pooled-mask-326` — two rungs down, skipping
`resolve` — reads **106 won, 21 lost**, p = 7.5 × 10⁻¹⁵. The two steps between them read 67/21 and
60/21:

```
(67 − 21) + (60 − 21) = 46 + 39 = 85 = 106 − 21
```

to the question. A ladder whose steps did not add would be three independent comparisons that happen
to sit in a column; these add because every one of them is the same corpus, the same pass count and
the same model. The check is a command, not an assertion in this file:

```
npx tsx eval/graph/merge.ts --shards <this run> --corpus /tmp/cb/test.json \
  --against <the mask shards> --against-name pooled-mask-326
```

## Reading the table

- **`Δ EX` and `σ` are about the same comparison** — the step from the rung above that has a reading.
- **`¥/question` is the rung's own bill divided by its denominator**, so a mechanism that raises the
  prompt by a thousand tokens shows up as a cost as well as a gain.
- **The endpoints and the sum of steps are printed together**, because the steps are differences of
  rounded rates and need not add to the difference of the endpoints to the last digit. A reader who
  adds them and finds a hundredth of a point missing should find that sentence next to the number.
- **A hole is the normal state while a measurement is outstanding.** `--strict` turns it into a
  non-zero exit; it is off by default because a tool that failed while a rung was being measured
  would be turned off rather than finished. A rung under `blocked` is not a hole: it is printed with
  its refusal, and `--strict` stays quiet.
