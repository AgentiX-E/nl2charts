# Guide 59 — DPC candidate selection by dual-paradigm consistency

## What this is

DPC (Dual-Paradigm Consistency) is a training-free way to choose between several SQL
candidates that all ran successfully. Instead of asking a model which statement *looks*
right, it executes an independent reimplementation of the question's logic — a second
paradigm, such as a Python/pandas program — and keeps the candidate whose rows best
agree with that reference. The paper reports the largest gains exactly where a model's
own consensus fails: on questions where most candidates share the same wrong answer,
DPC recovers a share of them by cross-checking against a different way of computing
the result.

nl2charts ships the **deterministic core** of that idea in `@agentix-e/nl2charts-ai`.
The model-driven half (building the reference program over the real database) is a
credentialed benchmark arm; this guide covers the core you can call directly and the
instrument that scores a recorded arm's artifact.

## The three functions

```ts
import {
  normalizeCell,
  bsF1,
  rankCandidates,
} from '@agentix-e/nl2charts-ai';
```

### `normalizeCell(value)`

One cell, reduced to a canonical spelling so the two paradigms are not penalised for
type differences. Decimals and numeric strings become four-decimal numbers; `null`,
`undefined`, `NaN` and the strings `"null"`/`"NaN"` all become one `null`; dates become
ISO strings; strings are trimmed. Bytes and big integers keep explicit prefixes.

```ts
normalizeCell('1.20');        // 1.2  — same as normalizeCell(1.2)
normalizeCell('  Paris ');    // 'Paris'
normalizeCell(Number.NaN);    // null
normalizeCell(new Date('2026-01-02T00:00:00Z')); // '2026-01-02T00:00:00.000Z'
```

### `bsF1(sqlRows, referenceRows)`

The bipartite-set F1 between a SQL result and a reference result. Rows are aligned by
optimal one-to-one matching (Hungarian, O(n³)) rather than by position, because SQL and
pandas do not promise row order. The numerator is total matching similarity; precision
divides by the SQL side's row count and recall by the reference's, so extra and missing
rows are both penalised.

```ts
const score = bsF1(
  [[1, 'a'], [2, 'b']],
  [['2', 'b'], [1, ' a ']],   // reordered and differently spelled — still agrees
);
// score.f1 ≈ 1, score.sqlRows === 2, score.pythonRows === 2
```

Both sides empty is agreement on an empty answer (`f1 === 1`); exactly one side empty
is disagreement (`f1 === 0`).

### `rankCandidates(reference, candidates)`

Score every candidate against the reference and return the highest-agreement one.
Ties go to the earliest candidate, so the function is deterministic and reduces to
"keep the first" when nothing agrees. An empty candidate set throws; an empty reference
is reported (all scores zero), not an error.

```ts
const chosen = rankCandidates(
  referenceRows,
  candidates.map((c) => ({ sql: c.sql, rows: c.executedRows })),
);
// chosen.index — 0-based position in the input
// chosen.sql   — the statement to run
// chosen.scores — every candidate's BsF1Result, in input order
```

## Exact identity is a different question

`canonicalRowKey(row)` gives a row an identity under the **benchmark judge**: `1`,
`"1"` and `true` are three different values there. The soft alignment above
deliberately normalises them together, because a cross-paradigm comparison that kept
them apart would be measuring the two type systems rather than the answer. Use
`canonicalRowKey` only when you need the judge's exact equality, never for alignment.

## The readout instrument

`eval/bird/dpc.ts` scores a recorded artifact — one case per question carrying the
reference rows, the executed candidates with their real rows, and the SQL the shipped
arm chose. It re-ranks each case and prints the paired difference against the shipped
arm:

```bash
pnpm bench:bird:dpc -- --in eval/out/dpc-artifact.json --out eval/out/dpc-readout.json
```

The readout reports wins, losses, ties and the paired net. A nonzero net is flagged as
a **finding** (`nonzero-net`), not silently adopted: adopting a mechanism is a separate,
evidence-gated decision that needs a paired reading on the split the leaderboard uses.
The workflow `text2sql-replication.yml` runs this readout in CI on dispatch.

## What this does not claim

No accuracy number is asserted here. The recorded candidates in this repository carry
result fingerprints, not raw rows, so a genuine BS-F1 score requires a credentialed arm
that executes candidates and the reference against the real database and writes their
rows into the artifact. Running the readout without such an artifact is not a benchmark;
it is an instrument waiting for data.

See also: [Guide 60 — APEX agentic exploration](60-apex-exploration.md),
[benchmarks and ablations](../benchmarks.md), [what a reading costs](../cost.md).
