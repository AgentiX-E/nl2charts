# Guide 37: A same-model gap is only as fair as the weaker arm

This guide records a correction made in round 249 after a user objection. It spends no new model
call beyond one registered dispatch, moves no leaderboard, and overturns a conclusion this project
had held for three rounds.

## 1. The objection

The ledger recorded a same-model OpenSearch-SQL reading: 67.05% for the competitor against 58.38%
for us, an 8.67pp gap (p=0.0004) on the same 346 questions, model, executor and judge. The project
had used it to close the `opensearch-mechanisms` lever with "all five mechanisms are ported; the
residual is a generation/retrieval + backbone-cost decision". The user asked the obvious question:
if we can read and run the competitor on our model, why can we not reproduce it?

## 2. What the objection exposed

The comparison was not arm-to-arm. `test/opensearch-baseline.test.ts:44` pins the fact that our
side was `metadata+evidence` — a single prompt, one call, **none** of the five OpenSearch-SQL
mechanisms switched on — while the competitor ran its fully loaded eight-node pipeline (21
candidates, result-set vote, three alignments, self-taught CoT, SQL-Like, BGE value retrieval).
Using a weak arm's score to conclude "we installed the mechanisms and still lose" is a reasoning
error: the mechanisms were never on our side of that measurement.

`tools/audit-arm-parity.mjs` turns this into a machine-readable verdict. It lists the seven
mechanisms the loaded pipeline carries, reads the capabilities of each of our arms from an explicit
catalogue, and refuses to let a non-parity arm support an exhaustion claim
(`supportsExhaustionClaim = false` for the shipped registry). Ten red-first tests pin the refusals.

## 3. The real lever, read from the depth ledger

`eval/bird/run.ts:1528-1542` holds the arithmetic that explains the whole result. Rebuilt by subset
from the twelve candidates of run `43473626220`:

| candidates | pool ceiling | majority-by-result |
| --- | --- | --- |
| 3 | 64.92% | 58.19% |
| 6 | 68.55% | 59.01% |
| 9 | 69.96% | 59.27% |
| 12 | 71.33% | 60.10% |

Depth buys the pool; the weak aggregator throws the gain away. The competitor's 67.05% is close to
what a 21-candidate pool can hold, achieved because its alignment/aggregation nodes convert that
pool. The lever to reproduce is the **aggregator**, not the candidate count — which is why the
earlier `candidate-pool-width` closure ("raising the ceiling does not raise the score") described
our weak selector, not the pool's value.

## 4. The fair re-reading

`bird-model.yml` gained an `exclude_dbs` input (red-first test in `test/bird-workflow.test.ts`), so
our arms can be scored on the competitor's subset without re-running the rival. The locked
coordinate — `split=minidev`, `exclude_dbs=card_games,codebase_community,european_football_2`,
`limit` blank — produces 346 questions with hash `753fe1ea7653e21c`, question-for-question
identical to the baseline (set diff 0, verified locally). The criterion was written to
`docs/benchmarks.md` before the dispatch.

Dispatch `46815380900` ran `select-mixed-rule-spread3` (9 candidates, result-set grouping, `shortest`
free rule) on those exact questions. Scored with this repository's own `oracle.py` and
`judgeOfficial` against the competitor's recorded predictions — no second model call:

| arm | EX | paired vs competitor |
| --- | --- | --- |
| competitor OpenSearch-SQL (loaded) | 67.05% (232/346) | — |
| ours `metadata+evidence` (zero mechanisms) | 58.38% | −8.67pp |
| ours `select-mixed-rule-spread3` (9-candidate pool + vote) | 61.56% (213/346) | −5.49pp, p=0.0226, MDE 6.43pp |

**Installing the mechanisms cut the gap by 3.18pp.** The user's objection was correct. The residual
5.49pp sits inside the run's 6.43pp MDE (`resolves=false`): the sign is significant, the size is not
resolved at 346 questions. The pool held a correct answer on 242/346 (69.9% ceiling) and the
aggregator returned 213 (88% conversion) — exactly the weak-aggregator pattern the ledger predicted.

## 5. Honest boundary and next step

This is not a byte-for-byte replication: the competitor used its own BGE index and paper prompts,
while our arm is a mechanism-family peer (9 candidates plus a result-set vote). The comparison
answers "can a loaded chain reach the leader on our model and corpus", not "is our code identical".
The 26-question unfinished tail in the competitor run makes 67.05% a lower bound, named in the
artifact. No SOTA claim is made and no leaderboard number moved.

The next lever is the strong aggregator — the `askdata-shape` alignment linker, specified with its
own pre-registered bars and still un-dispatched — rather than a deeper pool. If that closes the
residual, the mechanism gap is closed; if not, the honest verdict is that the remaining distance is
generation/demonstrations/backbone, backed by this artifact rather than by an unexamined assumption.
