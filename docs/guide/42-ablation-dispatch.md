# Dispatching a Reverse-Ablation Variant

Guide 41 priced what the committed answer already contains: the allowlist refused no program
(correctness action 0.00) and the three prompt-layer mechanisms reached all 93 rendered figures,
but their correctness deltas were printed as `requires dispatch`. This guide is the other half —
how a variant is actually paid for, and the wiring bug that had to be fixed first.

## The bug: an ablation that was never wired to the runner

Round 255 shipped `ablatePrompt` as an offline pure function in `eval/text2vis/generation-ablation.ts`.
The paid entry, `eval/text2vis/generate.ts`, still built every row with
`buildGenerationPrompt(question, data)` and had no mechanism argument. Dispatching an "ablated" arm
under that code would have re-bought the *same full prompt* three times and labelled three identical
readings as `goal`, `data` and `scaffold` — a paid no-op that a naive readout would report as "all
three mechanisms have zero delta". This is exactly the class of defect standing instruction 14
asks us to look for when a result would be surprising: the surprising part was that the mechanism
never reached the wire.

## The fix: one transform, one source of truth

The ablate constants and the byte-exact transform now live in `generate.ts`, the leaf module both
the runner and the offline pricer import. `ablatePrompt` delegates to `buildAblatedPrompt`, so a
paid variant and a priced variant are literally the same function — they cannot drift apart. The
transform refuses to run when the base prompt's expected sentence has moved, so a future edit to the
system prompt cannot silently turn a variant into an unreported no-op.

```
buildAblatedPrompt(base, ['goal'])     -> plan sentence withheld, every other byte intact
buildAblatedPrompt(base, ['data'])     -> CSV withheld, question kept
buildAblatedPrompt(base, ['scaffold']) -> fences + plt.show() contract withheld
```

## Running a variant

The paid workflow takes an `ablate` input (`none | goal | data | scaffold`):

```
gh workflow run text2vis-generate.yml -f limit=100 -f ablate=goal
```

The command forwards `--ablate goal` to the generate step. `parseGenerateArgs` accepts only the
three prompt-layer mechanisms and rejects `guard` (a runtime allowlist, priced offline instead) and
any unknown value, so a typo cannot silently become a full run. The generation artifact records
`ablated: "goal"` (or `"full"` for the main arm), making every reading self-describing.

Two isolation rules protect a three-variant ablation on one commit:

1. **Cache key** — a `steps.variant.outputs.slug` step output (`full` or the mechanism name) is
   interpolated into the judge cache key. Rule 5 of the workflow checker forbids interpolating a raw
   dispatch input into a cache key; flattening it through a step output keeps the key valid and the
   variants in separate cache partitions.
2. **Artifact name** — uploads are named `text2vis-generate-<slug>`, so three variants cannot
   overwrite one another's reading. The grader, decode (`default`), window (first 100) and rows stay
   byte-identical to the r254 main arm: only the withheld mechanism differs.

## Verification

17 red-first tests cover the runner transform, the `--ablate` argument (including rejection of
`guard`), the end-to-end `entryGenerate` seam that writes the variant label into the artifact, the
lockstep between runner and pricer transforms, and the workflow wiring that forwards `--ablate` and
separates the cache key and artifact name. The workflow checker passes all 15 workflows. Coverage
of `generate.ts` rose from 96.41/95.32 to 96.91/96.40 (lines/branches) with no regression in the
162-file ledger; `generation-ablation.ts` stays at 100/100/100/100.
