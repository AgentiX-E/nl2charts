# Guide 61 — Producing credentialed DPC and APEX artifacts

## What this is

Guides 59 and 60 cover the deterministic cores and the offline readouts. Neither can
produce the artifact they score. This guide covers the missing half: the **credentialed
producer** that turns a BIRD question set into a DPC artifact (candidates with real
executed rows) and an APEX artifact (bounded exploration traces). It lives in `eval/`
because it spends model calls and executes the benchmark database; it is dispatched
through GitHub Actions, never run on every push.

## Why the artifact needs real rows

The DPC readout ranks SQL candidates by bipartite-set F1 between their *executed*
result rows and a reference result. A candidate that only stores its SQL text, or its
`correct` flag, cannot be re-ranked — there is nothing to align. The producer therefore
executes every candidate against the real SQLite database through the same oracle the
benchmark judge uses, and captures the rows into the artifact. An APEX trace likewise
records the actions and the final statement; the producer executes that statement and
judges it so the paired readout has a correctness signal.

## The two-paradigm boundary

The reference a DPC candidate is scored against is the **executed gold statement**,
obtained by running `question.SQL` through the oracle. This is an authority result,
independent of the model that drew the candidates: the candidates come from the
injected `LlmProvider`, the reference comes from the dataset. It is deliberately *not*
presented as an independent programming paradigm (a Python/pandas reimplementation):
no such reimplementation exists in this repository, and calling the gold result one
would overstate what is measured. The readout answers a narrower, honest question —
*can agreement with the authority result pick a better candidate than the shipped
first draw?* — and marks any net as a finding, not an accuracy claim.

## Running the producer locally

The core is injected and testable without a credential:

```ts
import { produceDpcArtifact, produceApexArtifact } from '../eval/bird/produce.js';

// provider: any LlmProvider; execute: (db, sql) => real rows
const dpc = await produceDpcArtifact({
  questions, provider, execute, reference: referenceFromGold(execute),
  candidatesPerQuestion: 3, recordedAt: new Date().toISOString(),
});
```

The CLI shell builds those dependencies from the environment:

```bash
pnpm bench:bird:produce \
  --questions eval/.cache/bird/minidev/MINIDEV/mini_dev_sqlite.json \
  --tables   eval/.cache/bird/minidev/MINIDEV/dev_tables.json \
  --dpc-out  eval/out/dpc-artifact.json \
  --apex-out eval/out/apex-artifact.json \
  --limit 20 --candidates 3 --max-steps 6
```

`--limit`, `--candidates` and `--max-steps` are the cost controls. A question whose
gold statement fails to execute, or whose candidates all fail to execute, is skipped
rather than scored — an empty reference is not an independent answer.

## Dispatching through GitHub Actions

The `dpc apex produce` workflow is dispatch-only. It prices the run with `bench:spend`
before spending it, fetches the public split into cache, preflights the endpoint,
runs the producer, scores both artifacts with the paired readouts, and uploads all four
files. A 220-call minidev upper bound (20 questions × two baselines + three DPC draws
+ six APEX steps) prices at about ¥0.54 against the ¥10 gate.

The LLM key comes from an org secret named by `secret_name` (default
`DEEPSEEK_API_KEY`); it reaches the process only as `LLM_API_KEY` and is never written
to an artifact, a log, or the repository. The model and base URL are dispatch inputs,
so the same producer works with any OpenAI-compatible endpoint.

## Reading the result

The readouts print wins/losses/ties and a paired net against the shipped arm. A
`nonzero-net` line is a **finding** that motivates an experiment; adopting a mechanism
is a separate, evidence-gated decision. A number that moves with the model or the
prompt is never promoted to a leaderboard entry on the strength of a single dispatch —
and the readouts never invent a number when an artifact is missing or malformed.

See [guide 59](59-dpc-dual-paradigm.md) for the scoring core and
[guide 60](60-apex-exploration.md) for the exploration loop.
