# Guide 62 — The independent reference source in DPC

## The problem this guide fixes

Guide 59 defines DPC's agreement core (`bsF1` / `rankCandidates`) and guide 61
describes the credentialed producer. Until this change, the producer built the
reference that candidates are ranked against by **executing the gold statement**
(`referenceFromGold`). That is an authority result, but it is not reachable by a
product: a real product has no gold statement to run. A paired readout that used
it could therefore never be reproduced by the shipped product — the experiment
and the product scored with the same selector but obtained the reference in two
different, unreconcilable ways.

More importantly, the artifact did not say which reference it used. A reader
could mistake a gold-anchored calibration number for a signal the product can
reproduce.

## Two reference modes, named explicitly

The producer now records a `referenceSource` on the DPC artifact, and the readout
prints it in its header. There are two modes:

- `gold` (the default) executes the question's gold SQL. It is a **calibration
  upper bound**, independent of the model that drew the candidates, but **not
  product-reachable**. Its header reads `gold (calibration upper bound, NOT
  product-reachable)`.
- `derived` re-derives the answer independently: it asks the injected
  `LlmProvider` for a fresh statement from the schema, evidence and question
  **only** — no gold SQL and no candidate SQL is in the prompt — and executes it
  against the real database through the injected executor. This is the mode a
  product can reproduce on its own data, so its paired number is a genuine
  experiment/product-consistent signal. Its header reads `derived
  (product-reachable)`.

Artifacts written before this field existed are read as `gold`, so an old number
never silently gains credibility.

## Measured result and the promotion decision (round 277)

The first credentialed `derived` paired run (dispatch `47589792920`,
minidev, `deepseek-chat`, 20 questions) produced 8 eligible cases with
`referenceSource=derived` and **net 0 — 8/8 ties**: every candidate and the
shipped arm were wrong on all eight, so the consistency selector had no correct
candidate to pick. The derivation path itself works end-to-end in CI; the
selector simply gains nothing on a weak model at an extra recomputation call per
question.

`derived` is therefore **kept as an opt-in mode and NOT promoted to the default**.
`gold` remains the default, so the published calibration numbers stay stable, and
the artifact keeps naming its source so a `derived` number can never be read as
a gold-anchored upper bound or vice versa. This is an archived negative result,
not a pending improvement: promoting a mode with no net benefit would add cost
without adding accuracy. A future promotion would require a fresh paired run
showing a positive net on a diverse candidate pool where at least one candidate
is correct — a condition this weak-model sample never met.

## Using the derived mode

The derivation core is a provider-agnostic pure-ish function in `eval/`; every
side effect is injected, and nothing names a vendor:

```ts
import { deriveSecondParadigmReference } from '../eval/bird/secondParadigm.js';

// provider: any LlmProvider; execute: (db, sql) => real rows
const reference = await deriveSecondParadigmReference({
  question: 'How many rows?',
  schema: 't(a INTEGER)',
  evidence: '',
  provider,
  execute,
  db: 'db1',
  maxAttempts: 2,
});
```

It asks for one statement per attempt, extracts it (tolerating a markdown
fence), and executes it. The first statement that runs produces the reference
rows. A reply with no statement spends no execution; a statement that fails to
run is retried up to `maxAttempts`; if nothing ever runs, the function returns
empty rows — the producer skips the case rather than fabricating a reference.
`maxAttempts <= 0` means one attempt, so the function is total.

To produce a full artifact in derived mode, pass the flag to the CLI:

```bash
pnpm bench:bird:produce \
  --questions <questions.json> --tables <tables.json> \
  --dpc-out eval/out/dpc-artifact.json --apex-out eval/out/apex-artifact.json \
  --reference-mode derived
```

Or dispatch the `dpc apex produce` workflow with `reference_mode: derived`. The
workflow's spend gate charges the extra independent-recomputation call per
question in this mode, so an under-priced run cannot pass.

## Why this removes the experiment/product split

The agreement core (`bsF1`, `rankCandidates`) is exported from the product `ai`
package and is unchanged. What changes is that the reference is now obtained the
same way in both places: from schema + evidence + a provider + an executor, not
from a hidden gold statement. The product can call the same derivation with its
own provider and its own executor on its own database, then rank its candidates
with the same `rankCandidates`. There is no step in the readout that the product
cannot reproduce, and the artifact names its reference source so the two kinds
of number can never be confused.
