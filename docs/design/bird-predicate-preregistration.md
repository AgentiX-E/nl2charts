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
