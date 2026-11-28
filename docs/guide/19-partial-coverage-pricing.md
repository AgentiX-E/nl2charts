# Partial-coverage pricing: when a p-value of 1 means the ruler is broken

This guide explains why the first paired pricing run returned `mcnemarP = 1`, why that
number was not a finding about retrieval, and how the partial-coverage criterion in
`eval/bird/partial-coverage.ts` fixes the measurement. It follows
[18-value-pricing.md](18-value-pricing.md); read that first for the four instruments and
the dispatch seam.

## The symptom

The full-coverage run over 60 BIRD dev questions produced:

```
bothFull: 0   fusedOnly: 0   lexicalOnly: 0   neitherFull: 60
discordant: 0   mcnemarP: 1
```

Every arm failed every question. A McNemar test over zero discordant pairs can only
return 1. Read naively, that says "the two arms are indistinguishable". Auditing the
code (directive 14: a counter-intuitive result deserves a source audit) showed the
number was structurally forced by two defects in the criterion, not a property of
retrieval quality.

## Defect 1: full coverage against a partial-ownership gold set

`armCoversGold` in `value-pricing.ts` requires an arm to cover **every** gold field.
Gold comes from `gold-fields.ts`, which extracts every `table.column` the gold SQL
references — SELECT columns, JOIN keys and WHERE value columns alike. Value retrieval
owns only the columns a question names a value for. Both arms therefore miss the
SELECT and JOIN fields on almost every question, land in `neitherFull`, and can never
form a discordant pair. The ruler demanded a whole the mechanism was never responsible
for.

## Defect 2: a delta scored as if it were the fused arm

`buildPricedCase` stores in `semantic` only the fields the semantic arm supplied
**beyond** the lexical arm. The old scorer then asked whether `semantic` (that delta)
fully covered gold and called the result "fused". A delta is a subset of the semantic
arm by construction, so this compounded defect 1 and made "lexical wins" impossible —
the pair could only ever be one-sided.

## The fix: independent arms, partial credit, question as the unit

The new criterion changes three things, and nothing in the shipped prompt:

1. **Independent arms.** The pair is the product's lexical `values` retrieval
   (`findValues(buildValueIndex(profile), question)`) versus a fresh semantic retrieval
   (`searchSemanticValues` over the profile vocabulary). Neither is a subset of the
   other, so either arm can win a question and the exact test stays two-sided.
2. **Partial credit.** Per question we count how many gold fields each arm grounded.
   Strict inequality is one discordant pair; equality is a tie. A question no longer
   has to be fully grounded to carry information.
3. **The question, not the field, is the paired unit.** Counting the fields inside one
   question as independent pairs would be pseudoreplication — they share one retrieval
   call and one profile. The question is the unit the exact test consumes.

`eval/bird/partial-coverage.ts` exposes:

| Function | Role |
| --- | --- |
| `fusedArm(lexical, semantic)` | The union — **evidence only**, never a paired arm (a union cannot lose to its part). |
| `armHits(gold, arm)` | How many gold fields an arm grounded. |
| `pricePartialCoverage(cases)` | The paired sign test: wins, ties, exact p, field coverage, gain, resolution. |
| `buildCoverageCase(item, profile, lexical, provider)` | One case from a real dev question, both arms independent. |
| `runPartialCoverage(read, log, provider, limit, profileCache?)` | The injected CLI seam — CI-safe, no cache or key baked in. |

### Reading the report

```
questions: 60
fused wins: 16   lexical wins: 0   ties: 44   discordant: 16
McNemar exact p = 0.0000   delta = +26.67pp   95% CI [13.60, 39.73]pp   MDE = 18.68pp
field coverage — lexical: 1.71%   semantic: 7.85%   confirmed gain: 18 fields
```

- **The pair is the price.** `fusedWins` vs `lexicalWins`, and the two-sided exact
  McNemar p over them, are the decision signal.
- **Coverage and gain are evidence, not the price.** They explain *why* a question
  moved; a single coverage ratio is the "near-gold" number that
  [16-gold-fields.md](16-gold-fields.md) showed can flip sign under a wrong gold source.
- **`resolution` is the honesty check.** `pairedResolution` reports the minimum
  detectable effect (MDE) beside p. A null from an underpowered run must be read as
  "not resolved", never as "no difference". With zero discordant pairs it uses the
  rule of three instead of claiming a zero-width interval.
- `resolution.delta` is signed so a **positive** value means the semantic arm is
  ahead, matching `fusedWins` and `confirmedGain`.

## What the number is and is not

A **hash-provider** run is a HARNESS PROOF: the wiring is exercised end to end on real
cached SQL and profiles, but the hash vector is a lexical stand-in, not a semantic
model. The 16/60 reading above proves the criterion *can resolve* a contribution the
old criterion reported as zero; it is **NOT an accuracy claim**.

A **hosted-provider** run (an `EmbeddingProvider` injected from the Org secret in CI)
is a priced reading of the *same* code path in a real embedding space. Even then the
number prices **prompt grounding coverage** — whether the retrieved fields cover what
the gold SQL needs — not execution accuracy. Grounding coverage is necessary but not
sufficient for correct SQL.

Promotion into `SHIPPED_SQL` is a separate decision that needs this price to clear a
pre-registered threshold in a real dispatch. Nothing in this module promotes an arm.

## Running it

```bash
# Local harness proof — hash provider, no key, no network.
PARTIAL_COVERAGE_LIMIT=60 pnpm bench:bird:partial-coverage
```

The command reuses `providerFromEnv()` from `value-pricing.ts`: with no hosted
variables it builds the deterministic hash provider; with `PRICING_EMBEDDING_BASE_URL`
and `PRICING_EMBEDDING_MODEL` set it builds an OpenAI-compatible HTTP provider, whose
key is read from the environment by the Org-secret workflow and never printed. One
semantic search runs per question — no second embedding pass over the older
full-coverage instrument.

All three CLI seams (`read`, `log`, `provider`) are injected in `runPartialCoverage`,
so the same pure functions run against in-memory strings in CI, where `eval/.cache` is
gitignored and absent.

## Dispatching a priced reading

The `value-pricing` workflow is the only path that holds a key. It takes an
`instrument` input so one dispatch can run either ruler without a second workflow
that would duplicate — and drift from — the cache, secret and data-preparation
contract:

| `instrument` | Entry point | Ruler |
|---|---|---|
| `full-coverage` (default) | `pnpm bench:bird:price` | the audited full-coverage McNemar |
| `partial-coverage` | `pnpm bench:bird:partial-coverage` | the question-level partial-coverage sign test described here |

Both dispatch inputs share the same `limit` and `accept_cost` values. The CLI reads
`PARTIAL_COVERAGE_LIMIT` and, before the first embed call, enforces
`VALUE_PRICING_ACCEPT_COST` through the same audited `enforceCostCeiling` the
full-coverage ruler uses. A hosted configuration with no price row, or a projection
above the ceiling, is refused loudly and spends nothing; the hash provider has no
price and is never blocked. This cost-gate parity is deliberate: a dispatch that
injects `accept_cost` for both rulers must not let one of them spend unmetered.
The report name carries the instrument so two runs never overwrite each other.
