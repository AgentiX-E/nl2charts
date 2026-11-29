# Pricing OpenSearch-SQL's alignment half without a dispatch

Guides 20–24 reproduced and measured OpenSearch-SQL's *column recall* half: a deterministic
column hint raised hint coverage by 4.8pp, was wired into both the product and the execution
arm, and was then priced in execution — where it returned an honest null (EX 61.75% → 61.62%,
p=0.9076). The paper's other training-free contribution is a **consistency-alignment** module:
a literal that is not an exact database value but is a near-neighbour of one is rewritten to the
database spelling. That deterministic half has lived in the product as `alignSqlValues` since
round 224, yet no harness ever called it — one exporter, one unit-test file, zero production
callers. A capability nobody measures is a capability nobody can price.

This guide describes a replay that prices it over data already paid for.

## Why post-hoc, and why it costs nothing

The round-228 `bird-dev` artifact already carries 1,532 per-question records for the
`inline+evidence` arm, each with the predicted SQL, the gold SQL, the judged verdict and the
database id. Alignment does not touch the prompt or the generation: it rewrites literals in the
*prediction after the model has written it*. That means the whole experiment can be replayed
offline:

- **embeddings** come from `createHashEmbeddingProvider()` — deterministic, keyless, free;
- **database values** are read from the same BIRD SQLite files the dispatch judged on;
- **verdicts** are recomputed by executing both statements and comparing result sets.

No key, no network, no model call, no workflow dispatch. The reading is a property of cached
predictions, so it is reproducible and costs ¥0. This is exactly the discipline of guide 19's
partial-coverage ruler and guide 22's ceiling: know what a mechanism is worth before paying for
a larger instrument.

## The seam, end to end

`eval/bird/align-replay.ts` holds the pure logic; `eval/bird/align-replay-run.ts` is a thin CLI
that assembles the real dependencies.

```bash
pnpm bench:bird:align <bird-eval.json> --arm inline+evidence --out eval/out/align-replay-dev.json
```

`replayAll` takes injected `lookup(db, column)` and `judge(db, sql, gold)` dependencies, so the
core is testable without a database and the CLI only wires the real Oracle. The value lookup is
narrowed to database values that are a case-fold of some literal in the statement: the product
alignment only rewrites a literal to such a near-neighbour, and a dictionary column can hold
thousands of values — passing all of them to one embed call overflowed the stack on the real
corpus. The narrowing is semantically identical because a value sharing no token with the
literal cannot clear the 0.95 cosine threshold.

Both the before and after verdicts go through the *same* injected judge, so the comparison does
not mix the dispatched verdict with a locally reproduced one.

## A reader bug the replay found, and fixed

The first local judge compared ordered result rows. It reported 876 correct where the
dispatched artifact recorded 946 — a 70-question gap that was not a model result. BIRD's EX
compares result **sets**: a statement that fans out a duplicate tuple is judged on the distinct
rows. The local `tupleKey` kept the duplicate, marking predictions wrong that the dispatched
judge accepted. Deduplicating the tuple keys before sorting brought the local reading to
947/1532 against the artifact's 946 — a one-question difference from floating-point comparison,
with the paired delta unchanged. The set-semantics test now pins the bug. This is the standing
rule again: an implausible number is a reason to audit the instrument, not to publish it.

## The reading

Over the 1,532 cached `inline+evidence` dev predictions:

| quantity | value |
|---|---|
| predictions rewritten | 22 |
| questions gained (wrong → right) | 15 |
| questions lost (right → wrong) | 0 |
| EX before → after | 947 → 962 (+15, +0.98pp) |
| exact McNemar p (two-sided) | 0.000061 |

Every rewrite is the same shape — a case-mismatched literal changed to the spelling the database
actually stores (`Directly Funded` → `Directly funded`, `restricted` → `Restricted`,
`east Bohemia` → `East Bohemia` depending on the column). SQLite string comparison is
case-sensitive, so a wrong spelling returns a different result set; the rewrite is a real cause,
not a scoring artefact. Zero losses are expected: a case-only change never alters the query's
direction, and the rewrite only fires when the target is an exact database value.

This is a measurement instrument, not a shipping change. It does not edit dispatched SQL, does
not add a generation call and does not promote the rewrite into the default pipeline. Promotion
would need a *prospective* arm that supplies real database values to the generator before it
writes SQL — a different, paid question. What this reading establishes is that the alignment
half is worth that question: unlike the recall hint, it converts a ceiling into execution
accuracy on a paired, significant test, at zero measurement cost.
