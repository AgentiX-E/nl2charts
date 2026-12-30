# Evidence-grounded predicate block: BIRD failure census and pre-registration (round 467)

Round 467 asks two zero-call questions on the round-452 BIRD 60-question slice: what are the
frozen failures actually made of, and does any one candidate mechanism have a ceiling that can
clear the registered bar at a cost that fits the staged caps? Both answers are derived from
committed artifacts, with no model call and no database execution. The machine-readable
registration is `eval/prearms/bird-evidence-predicate.json`; the verifier is
`eval/bird/slice-rebucket.ts` (`pnpm bench:bird:slice-rebucket`).

## 1. Frozen inputs

| Input | File | Digest |
| --- | --- | --- |
| BIRD dev slice (60 questions) | `eval/baseline/bird-slice-60.json` | SHA-256 `d8c8706251ae9fa05ef908cf922063b516177e0ee600adeb568560d683e503b5` |
| Pre-registration | `eval/prearms/bird-evidence-predicate.json` | SHA-256 `83ee672fab2f515f8b42873228c4616579b96700bf839f6ad6d0b311a8092e74` |

The slice artifact joins the frozen dev slice (`slice` digest `2f0843cacf0704c7`, corpus digest
`db9e8a1aba23ddd9`; three widest databases `card_games`, `european_football_2`, `formula_1`,
twenty stratified questions each) with the two round-452 semantic-bird runs — `deepseek-chat`
run `52666358398` and `deepseek-reasoner` run `52666361500` — by question id, so each of the six
arms carries its failed statements beside the gold statements the bucket classifier compares
them against. `eval/bird/slice-freeze.ts` (`pnpm bench:bird:slice-freeze`) refuses to write an
artifact whose recomputed slice digest or corpus digest differs from the frozen pair, whose
arms do not cover the slice exactly once each, or whose passed count disagrees with the cases
marked passed.

## 2. Failure census (six arms, clause-level buckets)

| Run | Arm | Passed | Accuracy | Failed | table-set | predicate | projection | aggregate | window |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| chat | schema | 39/60 | 65.00% | 21 | 3 | 15 | 2 | 0 | 1 |
| chat | guide | 40/60 | 66.67% | 20 | 3 | 12 | 3 | 2 | 0 |
| chat | inline | 38/60 | 63.33% | 22 | 3 | 14 | 4 | 1 | 0 |
| reasoner | schema | 39/60 | 65.00% | 21 | 4 | 15 | 2 | 0 | 0 |
| reasoner | guide | 39/60 | 65.00% | 21 | 4 | 13 | 3 | 1 | 0 |
| reasoner | inline | 40/60 | 66.67% | 20 | 4 | 13 | 2 | 1 | 0 |

`predicate` is the largest bucket in every arm. Against the registered baseline (chat schema),
15 of 60 failures land in the target bucket, so the reach ceiling is 25.00pp against the +5.00pp
bar: `ceiling-clears-bar`.

## 3. Candidate mechanism: `evidence-predicate-recovery`

Aliases: `evidence-grounded-predicate-recovery`, `evidence-predicate-block`. It is a
deterministic, single-call prompt preprocessor aimed at the `predicate` bucket only:

1. Split the question's BIRD evidence into clauses on `;` and sentence-final `.` outside
   quotes; keep clauses stating a comparison, a function, or "refers to".
2. Resolve schema identifiers in each kept clause (case-insensitive, optional table qualifier)
   to owning `table.column` pairs; drop clauses with no resolvable column.
3. Collect literals (quoted strings, numbers, dates) in the clause and ground each against the
   SQLite column: exact case-insensitive match, then token prefix/substring match, at most
   three stored spellings; report numeric column affinity.
4. Emit at most six clauses and at most 600 characters, one line per clause, with the resolved
   column, operator and grounded literal or stored spelling.
5. Ask the model once with the same schema block, question text and answer lead as the
   baseline; the inserted block is the only prompt difference.

Boundary, fixed before any call: no SQL rewriting, no repair loop, no retrieved
demonstrations, no full-schema sample block, zero model calls in the preprocessor. Its name
and aliases are checked not to reopen a closed lever, and the five nearest closed levers
(`values-rewrite`, `corpus-compound`, `askdata-demonstrations`, `macsql-mschema`,
`join-path-hint`) are checked to exist and be closed.

## 4. Bar and staging

| Population | n | Minimum delta | Test | Net discordant wins |
| --- | ---: | ---: | --- | ---: |
| Slice | 60 | +5.0pp | two-sided exact McNemar, `p < 0.05` | 6 |
| Full dev | 1,532 | +1.0pp | two-sided exact McNemar, `p < 0.05` | 16 |

The slice runs first (paired baseline and treatment, `deepseek-chat` at temperature 0, one call
a question, no repair). The full dev split runs only if the slice clears the bar and only if
`spent + 1.5 × projected ≤ ¥10`; a negative slice closes the axis in writing.

## 5. Cost projection

From the measured round-452 chat schema arm over 60 questions (149,723 prompt tokens, 139,122
cached, 2,615 completion tokens) with the block capped at 150 uncached prompt tokens a
question:

| Stage | Base | Safety (1.5×) | Cap |
| --- | ---: | ---: | ---: |
| Baseline slice | ¥0.0477 | — | — |
| Treatment slice | ¥0.0657 | — | — |
| Paired slice | ¥0.1134 | ¥0.1701 | ¥1.00 |
| Paired full dev | ¥2.8955 | ¥4.3433 | ¥10.00 |

Both staged caps fit, and the reach ceiling clears the bar, so the decision is `preregister`.
The pre-registration is committed as `registered-not-dispatched` with all three approval flags
false; round 468 may dispatch the slice only after an explicit owner approval, and the tool
cannot start a paid run by itself.

## 6. What round 468 may do next

Round 468 implements only this registered mechanism: a deterministic evidence-to-predicate
block generator that refuses unresolvable clauses rather than guessing, a paid arm harness on
the frozen 60-question slice with the digest-verified inputs, and the exact McNemar verdict.
The full dev stage exists only as a conditional second dispatch. If the slice fails the bar,
the axis closes in writing and no later stage is run.

## 7. Round 468 harness (implemented, not dispatched)

`eval/bird/evidence-predicate.ts` implements the deterministic preprocessor with zero model
calls. `splitEvidenceClauses` splits on `;` and sentence-final `.` outside quoted strings and
keeps only clauses stating a comparison, a function, an `IS [NOT] NULL`, `BETWEEN`, `LIKE`/`IN`
or "refers to". `createSchemaIndex` / `resolveIdentifier` resolve identifiers case-insensitively,
with an optional table qualifier, to every owning `table.column`. `buildPredicateBlock` collects
quoted strings, numbers and dates, marks all-numeric columns, and renders at most six clauses and
600 characters (`BLOCK_MAX_CHARS`), one `- ` line per clause. Numeric literals on numeric
columns are emitted bare; every other literal is grounded through the async `StoredLookup`
port — exact case-insensitive match first, then token-substring match, at most three distinct
stored spellings joined by ` | ` — and falls back to the literal itself when none is found or the
lookup fails. Unresolvable clauses are dropped, not guessed; duplicate lines are skipped;
`IS NULL` / `IS NOT NULL` issue no lookup. `eval/semantic-bird.ts` gains `birdPredicatePrompt`:
the schema prompt with the trimmed block inserted between the schema block and the question, and
an empty or whitespace-only block returns the baseline messages byte-identically.

`eval/bird/predicate-arm.ts` implements the registered protocol. It validates every field of
`eval/prearms/bird-evidence-predicate.json`, refuses a registration/artifact digest disagreement
or a dev split whose recomputed slice digest, slice ids or per-question fields differ from the
frozen artifact, and projects both arms in one process: for each scored question it builds the
block once from a per-database `oracleLookup` (real SQLite through `eval/bird/oracle.py`), asks
`birdSchemaPrompt` and `birdPredicatePrompt` once each at temperature 0 through the metered
provider, executes both statements and judges them with the official set comparison. Cases are
sorted by question id; `onlyBaseline`, `onlyTreatment`, `netWins`, the two-sided exact McNemar
p-value, per-arm token counts and billed CNY are recorded. `stageGate` refuses any stage whose
`spent + safety projection` exceeds its cap; `--stage full-dev` is refused with exit 4 unless
`--slice-cleared` is passed, and both refusals happen before any provider call.
`.github/workflows/bird-predicate-arm.yml` exposes a manual `workflow_dispatch` (`stage` default
`slice`, `spent`, `slice_cleared`, `concurrency`) on the organisation `DEEPSEEK_API_KEY`, caches
`eval/.cache/bird/dev`, fetches dev with `BIRD_DBS=card_games,european_football_2,formula_1` and
uploads `eval/out/predicate-arm.json`. `test/evidence-predicate.test.ts` (18 tests) and
`test/predicate-arm.test.ts` (23 tests) cover the preprocessor, the prompt byte identity, the
protocol, both gates, the SQLite lookup, verdict branches and the CLI without a model call.

Verification: `eval/bird/evidence-predicate.ts` 100 / 97.08 / 100 / 100 and
`eval/bird/predicate-arm.ts` 100 / 96.01 / 100 / 100 (eval ledger; `eval/semantic-bird.ts` 99.71 /
99.69 / 100 / 99.71), 41 new tests, `check-workflows` 35 workflows clean, `check-commands` every
script registered. Status remained `registered-not-dispatched` until the slice dispatch recorded in §8.

## 8. Dispatched slice outcome (round 468)

One dispatch only: `bird-predicate-arm.yml` run `52745522930` on commit `0afd7a4` at
`2026-12-30T12:02:13Z`, `deepseek-chat`, temperature 0, one call per arm per question, 60 frozen
questions, 60 judged, 0 unjudgeable. The gate passed with `spent 0 + ¥0.170 ≤ ¥1.00`.

| Arm | Passed | EX | Tokens (prompt / cached / completion) | Bill |
| --- | ---: | ---: | --- | ---: |
| Baseline schema prompt | 39/60 | 65.00% | 149,723 / 139,122 / 2,593 | ¥0.0475 |
| Treatment plus block | 40/60 | 66.67% | 151,238 / 137,469 / 2,677 | ¥0.0545 |
| Paired | — | +1.67pp | — | **¥0.1020** |

Paired table: both correct 37, both wrong 18, baseline-only 2, treatment-only 3, net +1, exact
two-sided McNemar p = 1.0. The pre-registered slice bar was +5.0pp and p < 0.05, so the verdict
is `not-supported`: the delta is below +5pp and p is not below 0.05. The mechanism built 35
non-empty blocks and left 25 empty; the block changed the SQL in practice on the two non-empty
flips, one win (1040, 96 chars) and one loss (474, 204 chars). The remaining three flips (906,
999, 1001) had empty blocks, so the two prompts were byte-identical and the difference is model
sampling noise at temperature 0 — two wins and one loss for the same prompt. Among questions
whose prompt actually changed the paired result is 1-1, no signal.

The single non-empty loss is diagnostic: question 474's own BIRD evidence says
`baseSetSize < 10` while the question says "under 100" and the gold says `< 100`; the block
repeated the evidence faithfully and the treatment wrote `< 10`, while the baseline ignored the
evidence and matched the gold. Deterministic grounding of evidence cannot repair an evidence
fact that contradicts the question, and the 25/60 empty blocks show most evidence clauses did
not resolve into a renderable predicate against the schema.

Per the registration, a negative slice closes the axis in writing: the conditional full-dev
stage (1,532 questions) was **not** dispatched, no further arm is run on this mechanism, and the
shipped prompt remains `birdSchemaPrompt`. Total round cost **¥0.1020** (baseline ¥0.0475 +
treatment ¥0.0545), against the ¥1.00 slice cap; cumulative paid spend ¥2.7974. Compact evidence
is committed as `eval/baseline/predicate-outcome.json` (pinned by `test/predicate-arm.test.ts`);
the full artifact is `readings/468/predicate-arm.json` in the docs repository.
