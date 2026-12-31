# Semantic grain card: BIRD table grain pre-registration (round 478)

Round 478 adds the semantic layer's smallest deterministic fact to the BIRD schema prompt: the
grain of each table, the row count and the nullable columns, derived from the stored SQLite
database with zero model calls. The machine-readable registration is
`eval/prearms/bird-semantic-grain.json`; the harness is `eval/bird/grain-arm.ts`
(`pnpm bench:bird:grain-arm`).

## 1. Why this axis and not a closed one

Round 477's census of the frozen 535 BIRD failures puts 288 in `predicate` and 162 in `table-set`,
and the DeepEye grounding overlap has 160 of 197 overlap failures in those two classes
(`predicate` 108, `table-set` 52). Every prompt-level lever that tried to supply those facts from
the question or evidence is closed in writing: `values-rewrite`, `shape-rewrite`,
`bird-error-rewrite`, `sql-like-prompt`, `join-path-hint`, `macsql-mschema`, `askdata-demonstrations`
and `evidence-predicate-recovery` (round 468, +1.67pp at p = 1.0). All of them were derived from
the question text, the evidence, or the column descriptions that `macsql-prompt` already carries.

The semantic layer's own fact that no schema card states is the grain: `formula_1.lapTimes` has no
single unique column and is one row per `(raceId, driverId, lap)`; `pitStops` is one row per
`(raceId, driverId, stop)`. Telling a model which columns identify one row and which columns can
be NULL is a database-derived semantic statement, not a restatement of the question, and it costs
no extra call. It does not reopen any closed lever:

| Closed lever | Why this is not that |
| --- | --- |
| `values-rewrite` | No values are retrieved or rewritten; only structural facts from SQLite statistics. |
| `shape-rewrite` / `bird-error-rewrite` | No generated SQL is parsed, rewritten or repaired; the block is prompt context. |
| `macsql-mschema` | M-Schema adds column descriptions/samples; this adds the one multi-column uniqueness fact and NULL-ability from the database. |
| `join-path-hint` | No join path is given; relationships are already in the schema block. |
| `evidence-predicate-recovery` | Not derived from BIRD evidence or question text at all; deterministic per database. |

## 2. Mechanism `semantic-grain-card`

The treatment prompt is the round-452 schema prompt with one block inserted after the schema card
and before the question, exactly like the round-468 predicate block. The block is computed once per
database with zero model calls:

1. For each table, one aggregate scan: `COUNT(*)`, and per column the NULL count and
   `COUNT(DISTINCT column)`.
2. The grain is the unique single column (`COUNT(DISTINCT) = COUNT(*)`), preferring
   identifier-shaped names (`id`, `uuid`, `code`, `*Id`, `*_id`). When no single column is unique,
   two- then three-column combinations of foreign-key and identifier-like columns are probed with
   `SELECT COUNT(*) FROM (SELECT DISTINCT ...)`, capped at six candidate columns; no unique probe
   renders `none`.
3. The block lists one line per table: `- <table>: <rows> rows; grain: <col|(c1, c2)>; nullable: <cols up to 8 (+N more)>`.
4. The whole block is capped at 1,200 characters; the measured sizes on the three slice databases
   are `card_games` 646, `european_football_2` 772, `formula_1` 1,046 characters (13 tables).

Measured block sizes per database (local cache, 2026-12-30):

| Database | Tables | Block chars |
| --- | ---: | ---: |
| california_schools | 3 | 573 |
| card_games | 6 | 646 |
| codebase_community | 8 | 731 |
| debit_card_specializing | 5 | 433 |
| european_football_2 | 7 | 772 |
| financial | 8 | 591 |
| formula_1 | 13 | 1,046 |
| student_club | 8 | 625 |
| superhero | 10 | 717 |
| thrombosis_prediction | 3 | 433 |
| toxicology | 4 | 368 |

Question-weighted average over dev is 650 characters, well inside the 1,200-character cap. The
derivation reads SQLite only; it issues no model call and adds no second generation call.

## 3. Boundary

- One model call per question per arm, temperature 0, `deepseek-chat`, no repair loop.
- The grain block is the only prompt difference; an empty block yields the baseline prompt
  byte-identically.
- No SQL rewriting, no retrieved demonstrations, no value retrieval, no 70-call Agentar route.
- The pre-processor issues read-only aggregate queries against the stored SQLite file.

## 4. Bar and staging

| Population | n | Minimum delta | Test | Net discordant wins |
| --- | ---: | ---: | --- | ---: |
| Slice | 60 | +5.0pp | two-sided exact McNemar, `p < 0.05` | 6 |
| Full dev | 1,534 | +1.0pp | two-sided exact McNemar, `p < 0.05` | 16 |

The slice runs first (paired baseline and treatment). The full dev split runs only after the slice
clears the bar and only if `spent + 1.5 × projected ≤ CNY 10`; a negative slice closes the axis in
writing. Frozen slice digest `2f0843cacf0704c7` and corpus digest `db9e8a1aba23ddd9` pin the
inputs, and the harness refuses any digest or count drift before the first call.

## 5. Cost projection

From the measured round-452 chat schema arm over 60 questions (149,723 prompt tokens, 139,122
cached, 2,615 completion tokens), with the grain block capped at 300 uncached prompt tokens a
question (measured maximum 1,046 chars):

| Stage | Base | Safety (1.5×) | Cap |
| --- | ---: | ---: | ---: |
| Baseline slice | ¥0.0477 | — | — |
| Treatment slice | ¥0.0837 | — | — |
| Paired slice | ¥0.1314 | ¥0.1971 | ¥1.00 |
| Paired full dev | ¥3.3588 | ¥5.0382 | ¥10.00 |

Both staged caps fit. The pre-registration is committed with `registered` and `ceilingApproved`
true and `dispatched` false; the harness itself cannot dispatch, it only refuses below the gate.

## 6. Harness and gates

`eval/bird/grain-arm.ts` validates every field of the registration, refuses registration/artifact
digest disagreement, verifies the frozen slice against the dev corpus, runs both arms in one
process through a metered provider, executes gold and generated SQL through `eval/bird/oracle.py`,
judges with `judgeOfficial`, applies the exact two-sided McNemar bar, and records per-arm tokens
and billed CNY. `eval/semantic-bird.ts` gains `birdGrainPrompt`: the schema prompt with the trimmed
grain block inserted between schema and question; a blank block returns the baseline messages
byte-identically.

`.github/workflows/bird-grain-arm.yml` exposes a manual `workflow_dispatch` (`stage` default
`slice`, `spent`, `slice_cleared`, `concurrency`), uses the organisation's `DEEPSEEK_API_KEY`,
caches the dev split for all eleven databases, runs `pnpm bench:bird:grain-arm` and uploads
`eval/out/grain-arm.json`.

Tests: `test/bird-grain-arm.test.ts` (33 tests) covers the registration refusal matrix, the stage
gate, identifier quoting and stats SQL, id-like classification, composite-grain probing (two- and
three-column, none, failure), block rendering and truncation, prompt byte identity, verdict
branches, paired arm execution with scripted providers, unpriced models, no usage, sql errors, no
SQL, judge mismatch, real SQLite oracle end-to-end runs, the CLI wrapper and the environment
provider. `eval/bird/grain-arm.ts` measures 100% statements/branches/functions/lines.

## 7. What happens on dispatch

A slice dispatch (60 questions, CNY 1.00 cap) is the only paid step authorised by this
registration. If it reports `supported` (at least +5.0pp with exact McNemar p < 0.05), the full
dev stage (1,534 questions, CNY 10.00 cap) is dispatched with `--slice-cleared`. If it reports
`not-supported`, the axis closes in writing and no full-dev stage runs.

## 8. Dispatched slice outcome

Run `52869673378` on commit `cdbf6e6` (60 questions, all 60 judged, `deepseek-chat`, temperature 0,
one call per arm per question, no repair) returned:

| Arm | Passed | EX | Prompt / cached / completion | Bill |
| --- | ---: | ---: | --- | ---: |
| Baseline schema prompt | 41/60 | 68.33% | 149,723 / 139,122 / 2,599 | ¥0.0476 |
| Treatment plus grain block | 40/60 | 66.67% | 163,923 / 151,040 / 2,673 | ¥0.0532 |
| Paired | — | −1.67pp | — | **¥0.1008** |

both correct 38, both wrong 17, baseline-only 3, treatment-only 2, net −1, exact McNemar p = 1.0.
The registered verdict is `not-supported` (delta below +5.0pp), so the axis closes in writing and
the conditional full-dev stage was not dispatched. All 60 blocks were non-empty (card_games 646,
european_football_2 772, formula_1 1,046 characters; average 821). The five flips were 915 and
1001 won (`values`/`column-count` → `match`), 906 and 907 lost (`match` → `column-count`), and
1040 lost (`match` → `values`). The baseline arm scored 41/60 here versus 39/60 in round 452 at
the same temperature, so the paired noise band is ±1–2 questions; the grain card produced two wins
against three losses and no net gain.
