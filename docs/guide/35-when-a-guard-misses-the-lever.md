# Guide 35: When a guard misses the very lever it was built to stop

This guide records an instrument correction made in round 247. It spends no model call and moves
no leaderboard. It is about a failure mode that is easy to miss in a project that adds guards:
**a guard can be correct, tested, wired into `gate:all` — and still let through the exact mistake it
was built for, because the one value that matters was never entered into it.**

## 1. The hole

Round 246 built the closed-lever registry (guide 34) after rounds 245 proposed a paid backbone
experiment that had already been settled negatively. The registry held eight levers and the guard
refused each by name. On paper, the class of mistake was closed.

Round 247 re-read the ledger before proposing the next step and found a hole. The route that rounds
245 *and* 246 both ended on — "switch to another vendor / a stronger second provider" — was not one
of the eight. `assertNotClosed('cross-vendor', registry)` returned `allowed: true,
unregistered: true`. The guard would have waved through the very proposal that had been made twice.
The instrument was not broken; its memory was incomplete.

This is different from the round-246 bug (an alias shadowing an id). That was a rule implemented
wrongly. This is a rule implemented correctly over data that omitted the relevant case. Both are
real, and the second is harder to see because every test still passes.

## 2. What the ledger already said about vendor switching

The route was not untested — it was tested and forgotten:

- `40817333043` ran `glm-4-flash` as the `@second` model on all 1,532 dev questions. It raised the
  ceiling by 2.7pp (1,018 questions answerable versus 977), yet the arm scored **−1.11pp
  (p = 0.0498)** because the selector discarded 75 of the newly-answerable questions instead of
  17. The same-vendor control lost −0.78pp on the same questions. The sign is the same under both
  vendors: what costs accuracy is a candidate the three prompts were not written for, not which
  company wrote it.
- `42733442619` showed why the second vendor's reasoning endpoint had looked broken. Asked without
  a capability declaration it returned **14 of 28 empty replies**; declared as
  `{family: 'reasoning', thinkingSwitch: true, maxOutputTokens: 16384}` it returned **0 of 150**.
  The repair was a declaration, not a bigger model or a larger budget.
- `glm-4.5` is quota-blocked (429) on this account at the concurrency the harness uses.

A vendor switch is therefore a measured negative with a known cause, not an open lever. It belongs
in the registry.

## 3. The fix

`eval/baseline/closed-levers.json` gains a `cross-vendor` closed entry with all the spellings the
team actually used — `vendor-switch`, `second-provider`, `zhipu-second`, `glm-second`,
`glm-4-flash`, `glm-4.5`, `glm-4.6`, `cross-model-pool`, `select-cross`, `another-provider` — so a
future proposal that names any model, any role, or any vendor resolves to the same closed verdict.
The registry is now 9/9. Nine new red-first tests pin that every spelling is refused and that the
refusal quotes the evidence run `40817333043` and the capability finding. `gate:all` validates the
registry and runs its self-test; `--check cross-vendor` and `--check glm-4.6` both refuse with
RC = 1 before any call is bought.

The aliases are deliberately broad. A guard whose coverage depends on the proposer using the
registry's canonical id is a guard that fails on the words people actually write.

## 4. A related audit: is the backbone negative result clean?

The same rule-14 pass asked a harder question. `deepseek-v4-pro` defaults to the *chat* capability
row (4,096-token budget, sampling sent), and the ledger records 50 of 366 empty replies when it was
under-declared — the identical failure shape `glm-4.6` showed. Could the −2.09pp that closed the
backbone have been an empty-reply artifact rather than a real reading?

The artifact answers it. Run `45090651019` records `reasoning: 2385` tokens per case across 1,532
cases: the wide base thought and answered. The negative is genuine, and closing `backbone-wide`
stands. This is worth stating explicitly because a guard that records a negative is only as sound
as the run behind it; when a result is counter-intuitive, check the artifact, not just the gate.

## 5. What this does not do

This correction does not claim SOTA, move a leaderboard, or forbid new work. It records what has
been measured so the next experiment starts from what is still open. An unregistered lever is still
allowed through, flagged, because a genuinely new mechanism must not be silently blocked. If the
facts change — a vendor's quota is restored with a different price, a new endpoint appears — the
right action is to add a new run, not to delete the old entry.
