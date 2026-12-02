# Guide 34: The closed-lever registry — why a paid experiment can be refused before it is bought

This guide explains an instrument added in round 246. It spends no model call and moves no
leaderboard. It exists to stop one specific, expensive mistake: proposing as "the next paid step"
an experiment that this repository has already run and closed.

## 1. The mistake the registry prevents

Round 245 proposed a "backbone upgrade" as the next controlled experiment, with a budget to match.
Round 246 read the benchmark ledger and found that this experiment had already been run twice:

- `S1-b` put `deepseek-v4-pro` — 1.6T total / 49B active parameters, 5.6× the width of the shipped
  base — on the `inline+evidence` arm and measured **+3.13pp at p = 0.0004**.
- `45090651019` put the same wide base on the prompt the product actually sends, `macsql-bird-os`,
  over the same 1,532 dev questions, and measured **−2.09pp (63.64% vs 66.58%, p = 0.341)** for
  **¥110.08 — 39× the shipped route's bill**.

The registered adoption criterion was `≥ +2.30pp with p < 0.05`. A negative reading cannot satisfy
it, so the base-model route was closed. Repeating it in round 246 would have bought a number the
repository already held, in the other direction from the one proposed. That is the exact behaviour
the project's own rule 15 forbids: do not re-run a competitor or a lever for a number already
recorded.

The reason the proposal was made at all is structural. The conclusions live in a 600 KB prose
ledger (`docs/benchmarks.md`) and two guides; nothing a gate reads asks "has this lever already been
closed?" A reader can miss a paragraph. A machine should not.

## 2. What the registry holds

`eval/baseline/closed-levers.json` is a small, machine-readable memory. Each entry records:

| field | meaning |
| --- | --- |
| `id` | the canonical lever name, e.g. `backbone-wide` |
| `aliases` | other names a proposal might use, e.g. `deepseek-v4-pro`, `stronger-model` |
| `domain` | `text2sql` or `text2viz` |
| `verdict` | `closed` or `open` |
| `evidence` | the run id (or ledger section) that settled it — **required when closed** |
| `reason` | the measured result and the criterion it failed or met — **required when closed** |

A lever is closed only when a **run** settled it. "We decided not to" is not a closure, and the
validator refuses a closed entry that names no evidence or reason. That distinction is what keeps
the registry from becoming a list of opinions: every closed row points at an artifact.

Eight levers are registered at launch: the wide backbone, the decoding mode, online synthetic
examples, the corpus compound, candidate-pool width, selector redesign, the five OpenSearch-SQL
mechanisms, and the opt-in advisor's LIDA parity.

## 3. The dispatch-time check

`tools/check-closed-levers.mjs` exposes one function and one CLI:

```js
import { assertNotClosed } from '../tools/check-closed-levers.mjs';

const verdict = assertNotClosed(proposedLever, registry);
// verdict.allowed      -> false for a closed lever
// verdict.reason       -> names the lever, its evidence run and its measured result
// verdict.unregistered -> true for a lever not in the registry
```

```sh
node tools/check-closed-levers.mjs                 # validate the whole registry
node tools/check-closed-levers.mjs --check backbone-wide   # refuse a closed lever (exit 1)
node tools/check-closed-levers.mjs --self-test      # exercise every rule without a model
```

A closed lever is refused with its evidence and reason in the message, before any call is bought:

```
CLOSED-LEVERS: backbone-wide (backbone-wide) is closed [45090651019; S1-b run 42250903916]:
deepseek-v4-pro scored -2.09pp at the frontier prompt macsql-bird-os ... Base-model route closed.
```

An **unknown lever is allowed through but flagged**. The registry is a memory, not a permission
system: a genuinely new mechanism must never be silently blocked. The flag is a prompt to record a
verdict before spending repeatedly on it.

## 4. Why this is in `gate:all`

Two commands were added to the quality gate: `check-closed-levers.mjs --self-test` exercises every
validation rule, and `check-closed-levers.mjs` validates the real registry. A malformed entry, a
duplicate id, an unknown verdict or domain, or an alias that shadows a closed lever's id now fails
the build. `test/closed-levers.test.ts` pins the same contract in TypeScript, including a real bug
the tests found during implementation: an alias declared by an earlier entry could collide with an
id declared by a later one, because the first draft collected ids incrementally. The validator now
collects all ids before checking aliases.

## 5. What this does not do

It does not claim SOTA, does not move a leaderboard, and does not forbid new work. It records what
has been measured so the next experiment is chosen from the levers that remain open, and so a
future round cannot spend money re-learning a negative result. When the frontier's corpus changes,
a closed lever's reason may stop applying — the entry stays in the registry with its evidence, and
re-opening it means adding a new run, not deleting the old one.
