# Shipping the combination the benchmark measured

A benchmark produces one number per arm. The number is only usable by the product if the product can
be put into the state that number describes — and until round 328 it could not, at least not by
reading anything the benchmark wrote.

## The split

Three facts decided what the product did, and they lived in three places:

| fact | where it lived | what kept it true |
|---|---|---|
| which arm runs when nobody says | `eval/graph/default-arm.json` | `promote.ts` refuses an arm that has not earned it |
| what that arm *is* — thirteen switches | `armOptionsOf` in `eval/graph/run.ts` | the benchmark's own tests |
| what a caller gets | the library's defaults | nothing |

The third row is the gap. `GraphLlmOptions` defaults most mechanisms to off; the promoted arm
turns on `repair`, `trimIdentifiers`, the store's spelling, the fit and the empty-answer arrow
probe, and shows three masked examples. A caller who read the benchmark's headline — 79.22% execution accuracy on 2,348
questions, round 326 — and then called `createGraphLlmGenerator({ provider })` was running a different
product than the one that scored 79.22%, and nothing in either repository said so.

## The fix: a recipe, and a test that reads both sides

`GRAPH_RECIPE` (`packages/ai/src/graph-recipe.ts`) is the arm as data: the thirteen switches plus the
three coordinates that identify the *prompt* rather than the options.

```ts
import { GRAPH_RECIPE, shippedGraphOptions } from '@agentix-e/nl2charts-ai';

GRAPH_RECIPE.arm;            // 'llm-link-exemplar-mask-resolve-retry-arrow-clauses'
GRAPH_RECIPE.shots;          // 3 — worked examples per question
GRAPH_RECIPE.maskedExamples; // true — the examples are renamed, so they may cross a schema
GRAPH_RECIPE.arrowProbe;     // true — EMPTY is first retried with every arrow reversed
GRAPH_RECIPE.clauseNormaliser; // true — deterministic clause rewrites run after the reply

const shipped = shippedGraphOptions();
createGraphLlmGenerator({ ...shipped, provider, exemplars: myExamples });
createGraphAsk({
  ports,
  delegate,
  emptyRetry: shipped.emptyRetry, // the asker reads these two, not the generator
  arrowProbe: shipped.arrowProbe,
});
```

The split matters: `shippedGraphOptions()` returns one object because a caller assembling the two
halves needs one recipe, but `emptyRetry` and `arrowProbe` are options of `createGraphAsk` and the
generator ignores them. A snippet that spread the whole object into the generator only would run
the generator correctly and leave both asker switches at their defaults — the arrow probe off.

`test/graph-recipe-parity.test.ts` reads `eval/graph/default-arm.json` and requires the two to agree
**field by field**, in the direction that matters: every switch the arm resolves to must appear in the
recipe with the same value, and the recipe may carry no switch the arm does not have. A promotion to
another arm therefore cannot land without moving the recipe, because `promote.ts --adopt` writes both
files in one command and CI refuses the push that updates only one.

## What the recipe deliberately does not carry

- **The provider.** A caller's key and model, not a measurement.
- **The example source.** The arm's examples come from a corpus the caller owns. The recipe states the
  count and whether they are masked, which are the two things that change the prompt bytes.
- **The store index.** `linkValues` is the runner's word for "this arm reads the store's values"; in
  the library the same fact is the presence of `valueOwners`. A boolean here would be a switch that
  does nothing, which is the exact shape of a hook this repository has already paid for once.
- **Options the arm does not vary.** `withSchema` and `prune` are the library's measured defaults
  (rounds 292 and 294), stated where they are used. A recipe that restated them could disagree with
  them, and the disagreement would look like configuration.

## The one switch that was a gap, and what closed it

Through round 328 `GRAPH_RECIPE.emptyRetry` was `'off'` while the library's default for
`createGraphAsk` was `'diagnosed'`: the promoted reading had run without the empty-result turn, so the
product was running a mechanism the benchmark had never priced. The recipe said what was measured —
which was right — but the divergence was real and pointed the other way from the usual drift.

Round 329 closed it by measuring the turn on the arm it would ship with:
`llm-link-exemplar-mask-resolve-retry` is the shipped arm plus the turn, and one pool dispatch read
**80.88% against 79.22%** (68 questions won, 29 lost, p = 9.3 × 10⁻⁵, every graph up). The recipe now
carries `'diagnosed'`, and the library and the benchmark agree.

The interesting part is how it got past the gate, because a gate that is talked into a decision is not
a gate:

- the third column fell by 0.30pp, and the gate had been refusing any fall at all;
- reading `eval/graph/executable.ts` shows the column is scored on the **first pass's** statement, and
  the turn is built after a first pass whose prompt it does not touch — so the turn has no channel to
  the column it was refused on, and the difference was sampling;
- so both guards are now stated in standard errors (`GUARD_SIGMAS = 1.96`), the same 95% bar the win
  must clear, and 0.30pp on 2,348 questions is 1.24σ.

A gate may not act on a difference its denominator cannot resolve. That is the sentence to keep.

## Round 364: the arrow probe

`llm-link-exemplar-mask-resolve-retry-arrow` adds one deterministic step to the shipped arm: when a
statement ran and returned no rows, reverse every directed relationship pattern and run the statement
again before `emptyRetry` spends a second model turn. A replay over the frozen 2,348-question
artifacts priced the probe at 12 fixed of 33 covered empties, and the round 364 pool dispatch measured
the whole arm: **1,978/2,348 = 84.24% EX** against 80.88% (151 questions won, 72 lost, exact McNemar
p = 1.31e-7), PSJS 0.9001, executable 99.57%, every graph up, ¥16.79 against ¥17.53. The probe was
adopted on 75 questions (69 ended correct) and added no model call: it intercepts EMPTY before the
turn and saves that call on every adopted reversal. All 29 boolean-gold questions stayed correct.

The promotion ran through the same gate and the same one command: `promote.ts --adopt` moved
`eval/graph/default-arm.json`, `GRAPH_RECIPE` (now with `arrowProbe: true`) and the workflow default
together. Round 365 closed the product-side gap: `packages/mcp/src/graph-tools.ts` now builds the
generator from `shippedGraphOptions()` when the deployment supplies a `provider`, passes the recipe's
`emptyRetry` and `arrowProbe` to `createGraphAsk`, and leaves a model-free deployment on the rule
table. `packages/mcp/test/graph-tools.test.ts` pins the parity field by field.

## Round 365: the recipe reaches MCP, and the recipe states its repair budget

Two gaps from the round 364 audit closed in code. First, `GraphToolOptions` gained an optional
`provider` (plus the caller-held `exemplars`, `exemplarNote`, `valueOwners`, `maxTokens`,
`temperature`). With a provider, `ask_cypher` and `ask_sparql` run the shipped recipe: the generator
gets every `shippedGraphOptions()` switch, `createGraphAsk` gets `emptyRetry: 'diagnosed'` and
`arrowProbe: true`, and `strategy` is the measured `llm-first`. Without a provider the tools stay on
the rule table unchanged. The mutation matters because MCP previously passed no generator at all and
could only reach the rule table (0.00/20 on the LDBC fixture); the test suite proves the probe turns
an empty first answer into the reversed-arrow answer with one model call, and that the generator
option keys are exactly the shipped switches plus the caller's values.

Second, `SqlRecipe` now carries `repairs`. `SHIPPED_SQL` and `ASSEMBLED_SQL` declare `repairs: 0`,
and `resolveShipment()` returns it, so `askQuestion` passes `maxRepairs: shipped.repairs` unless the
deployment overrides `AskOptions.maxRepairs`. That removes the pipeline default of 3, which no
reading had priced while the tool description claimed "repaired once". The reading behind zero: the
one paired repair dispatch (`macsql-prompt+repair`, run 45866761911) read +1.31pp pooled but only
+0.39pp on the 23 changed prompts (p = 0.0703), and a second dispatch read +0.98pp (p = 0.0627); the
turn was not adopted.

The shipped SQL recipe itself (`SHIPPED_SQL`: arm `macsql-prompt`, 400 schema lines, linking off,
repairs 0, SQLite) carries its canonical BIRD dev reading: run `44991167518` read **1,010/1,532 =
65.93%** against the assembled prompt's 980 = 63.97% (paired 119:89, +1.96pp, p = 0.0441, 317
bill-bearing tokens/case: 183 miss + 134 reply). The same run and decision are what `eval/bird/shipment.json`, `docs/benchmarks.md` and
`packages/ai/test/recipe.test.ts` carry; a recipe field without this line would be a name without a
reading. The tool descriptions now say a refused statement is reported with the engine's
diagnosis. Because the CLI host is a deployment surface, it exposes the same override as
`--max-repairs <n>` (absent keeps the recipe's 0); the usability instrument opts into `--max-repairs 3`
so its repair-path readings (`sql-repair`, `repair-exhausted`) continue to measure the protocol they
were defined on, while `test/ux-readings.test.ts` pins those counters.

## Checking the endpoint before paying for a graph

`npx tsx eval/graph/probe.ts` sends one request (eight tokens, temperature 0) to the endpoint the
runner would use and exits non-zero if it is gone. It runs in `graph-real.yml` before the corpus is
fetched and the graph loaded:

```
- name: Probe the endpoint before paying for a graph
  if: inputs.arm != 'rules'
  run: npx tsx eval/graph/probe.ts
```

Why it exists: round 327 dispatched three wide-evidence jobs at once, they collapsed (78.69 → 55.74 →
0.82), and the serial retry answered **nothing** — 1,098 of 366 questions came back
`NL2C_E_LLM_UNAVAILABLE` after fifty minutes of job time. Both runs were refused, correctly, by the
sample guard and the provider guard. Both were refused at the end. The probe asks the same question at
minute one, and what it cannot promise — that the endpoint holds for the next hour — is what those two
guards still do.

## Round 378: the SQL recipe can state the working-note lever

The pre-registered BIRD arm `macsql-prompt-reasoning` differs from the shipped SQL recipe
(`SHIPPED_SQL`: `macsql-prompt`) by exactly one lever: `reasoning: 'sql-like'`, the eight-label
working-note block before the statement. `SqlRecipe` and `resolvePrompt` had no field for it, so
promoting that arm after its pre-registered bars passed would have required editing the seam at
the moment of promotion — the one moment where the product prompt can silently diverge from the
measured one.

`SqlRecipe` now carries optional `reasoning`, and `resolvePrompt` forwards it into `PromptOptions`.
It is unset on both `SHIPPED_SQL` and `ASSEMBLED_SQL`, so the shipped prompt is unchanged byte for
byte; a skeleton with no slot for the block (anything other than `macsql-bird`) is refused by the
same `assertTemplateCarries` check the builder makes. `packages/ai/test/recipe.test.ts` pins the
path from a recipe object to the two `buildAskMessages` messages and requires them to equal the
arm's own prompt, so once the arm clears its bars the promotion is a data declaration, not new
plumbing.

## Round 379: the candidate recipe is checked against its arm before anything is promoted

`eval/bird/recipe.ts` already compared the shipped prompt with the arm it was measured as, per case.
It now also compares every pre-registered promotion candidate (`PROMOTION_CANDIDATES`, currently
`macsql-prompt-reasoning` as `{ ...SHIPPED_SQL, arm, reasoning: 'sql-like' }`) against its arm on
the same path. Two changes make that possible without touching the product:

- `compareCase` takes the recipe as a parameter and resolves it through `resolvePrompt`, so a
  candidate that is not in `SQL_RECIPES` can be compared without first being shipped; a dialect the
  recipe cannot state is refused by `resolvePrompt` itself rather than by a guard.
- `runPromotion` and `promotionLines` print one preflight per candidate. `pnpm bench:bird:recipe`
  runs both readings with zero model calls and exits non-zero if either differs.

On the dev file's 1,534 questions (500 on minidev) the candidate is identical to the arm on every
case: `identical: 1,534 / 1,534`. Promotion after the pre-registered bars pass is therefore a data
declaration on a seam that has already been proven to send the measured prompt, not a code edit made
at the moment the product moves.

## Round 380: a promoted recipe declares the arm it superseded, and the ledger folds through it

Auditing the promotion path against a hypothetical passing reading of `macsql-prompt-reasoning`
found that the seam was not yet promotable by one declaration: the ledger's first row names the
challenger `macsql-prompt`, and once `SHIPPED_SQL.arm` moves to the promoted arm,
`recipeForArm` no longer resolves the historical row, so the very chain that put the current prompt
in the product breaks and the fold falls back to `assembled`. A second fault hid behind it: a row
for an arm no recipe can resolve was refused as `unknown-arm` without a `problems` entry, so an
earlier row kept `checkShipment` green while a passing decision sat unapplied in the ledger.

Three data-and-gate changes close it:

- `SqlRecipe` gains optional `supersedes`: the arms this combination replaced. `recipeForArm`
  resolves a recipe by its `arm` or any arm it supersedes; the prompt is unchanged.
- `adjudicateShipment` folds the arm each step leaves in place instead of reading the current
  recipe table's arm, so a historical row stays chained after the product moves on. It (and
  `adjudicateDecision`, `checkShipment`) accepts an optional recipe list so the post-promotion tree
  is testable without editing the shipped constants.
- `checkShipment` reports a ledger row whose challenger no recipe resolves as a problem, so a
  winning-but-unapplied decision cannot leave a green build.

The promotion candidate in `eval/bird/recipe.ts` declares `supersedes: ['macsql-prompt']`. Tests in
`packages/ai/test/shipment.test.ts` fold a two-step chain over a promoted recipe (ships, ends on
`shipped-sql`), break it when `supersedes` is omitted (`unknown-arm`, ends on `assembled`), and
refuse a ledger that stops on the superseded arm while the product ships the new one. `test/bird-ship.test.ts`
pins the unknown-arm problem; `test/bird-shipped.test.ts` accepts a fully promoted tree (ledger,
baseline, R-VES and recipe) with no problems. No production prompt changed and no paid call was made.

## Round 381: the preflight proves the whole combination, not only the bytes it renders

Round 379's preflight compared the two messages `buildAskMessages` returns. Two levers a recipe
states never show up in those bytes the way that comparison reads them, so a candidate could pass
as identical while running a different combination:

- `repairs` — the turn budget spent after a refused statement — is not part of the prompt at all.
  A candidate with `repairs: 1` against an arm measured at `0` compared identical on every case.
- `compareCase` passed `schemaLines: BIRD_SCHEMA_LINES` as a payload override, so a recipe that
  declared a narrower card was resolved at 400 lines and reported identical. The recipe's own width
  is the width the product sends; resolving anything else asks about a prompt the recipe does not
  describe.

Three changes close both:

- `compareLevers(arm, recipe)` checks the levers outside the rendered messages: `repairs` against
  the arm's own budget and `schemaLines` against the harness card width (`BIRD_SCHEMA_LINES`).
- `compareCase` resolves the recipe with no width override, so the recipe's declared card is what
  is rendered and compared.
- `runRecipe` and `runPromotion` carry the lever problems in `problems`; `runPromotion` also
  refuses a candidate whose recipe declares an arm other than the one the candidate names.
  `promotionLines` prints the problems and drops the reassuring sentence when any exist, and
  `main` exits non-zero when a candidate differs on prompt bytes *or* levers. `main` takes the
  candidate list as an optional parameter so a lever-only refusal is reachable from a test.

Seven tests in `test/bird-recipe.test.ts` pin the behaviour: the pre-registered candidate agrees with
its arm on the hidden levers; a candidate with `repairs: 1` is reported even though its prompt is
identical on all seven cases; a wider card is reported even when the fixture fits in both widths; a
narrower card differs on every case because it is rendered at its own width; a recipe naming a
different arm than the candidate is refused; and `main` exits 1 for a lever-only difference. On
minidev and dev the preflight is unchanged at 500/500 and 1,534/1,534 identical; no model call was
made and no shipped prompt changed.

## Round 382: the pre-registered working-note arm is measured and retired by its own bars

Round 370 registered `macsql-prompt-reasoning` — the shipped `macsql-prompt` with the eight-label
SQL-Like working note — against `macsql-prompt` on the BIRD dev split before the arm had a
reading, with four bars: (a) accuracy at least +1.0pp (>= 16 net cases of 1,532) with exact
McNemar p < 0.05; (b) one call a case and the prompt cost guard (prompt <= 1.20x, cached share
down at most 10pp, list-price bill <= 1.50x); (c) the four non-error failure shapes (`values`,
`row-count`, `column-count`, `empty`) each regressing by no more than 1.0pp; and (d) a failure
retires `sql-like-prompt` into closed-levers with no second arm, while a pass still needs a
second confirming dispatch before adoption.

This round turned those bars into arithmetic and ran the dispatch:

- `eval/bird/prereg.ts` (`pnpm bench:bird:prereg --artifact eval/out/bird-eval.json`) reads a
  paid artifact and decides the four bars without a model call: paired counts and the exact test
  come from `pairOutcome`, the three budget ratios from `costCheck`, and the shape shares from the
  artifact's own failure reasons. It returns `confirm` (second confirming dispatch required),
  `close` (retire the lever, no second arm), or `unreadable` (fix the artifact; nothing closes).
- The budget was approved and the single dual-arm run `49772626932` scored 1,532 dev questions on
  `deepseek-chat` (served as `deepseek-flash`), one call a case, no A/A control.
- **The verdict is `close`.** `macsql-prompt-reasoning` scored 1,006 against `macsql-prompt`'s
  993: +0.85pp with 90 wins and 77 losses (net +13), exact McNemar p = 0.3531. The accuracy bar
  failed. The budget bar passed (1.00 calls a case, prompt 1.04x, cached share 95.0% to 92.4%,
  bill 0.71x) and the shape bar passed (`values` -1.17pp, `row-count` 0.00pp, `column-count`
  -0.65pp, `empty` 0.00pp). `sql-like-prompt` is recorded as closed in
  `eval/baseline/closed-levers.json`; the shipped prompt stays `macsql-prompt`.

Two readings came with the run and neither alters the verdict. The same-run baseline read
993/1,532 = 64.82% against the canonical 65.93% of run `44991167518` and the 65.08% of run
`49462063252`, which is the same-arm displacement already seen on this split; the paired delta
inside one artifact is the only comparison the verdict rests on. Completion tokens a case were 228
on the baseline (117 on the working-note arm) at the same served model, against 134 when the
canonical reading was taken (`shipment.json` records the bill-bearing total of 317 a case); the
budget guard prices what a dispatch
actually spends rather than what the ledger last recorded. The frozen reading is
`eval/baseline/bird-reasoning-dev.json`, and `test/bird-prereg.test.ts` rebuilds a paired artifact
from its counts and re-derives the recorded verdict with `judgePrereg`.

## Round 383: the price ledger was one case, and the spend basis was refreshed

Round 383 made no model call. `eval/bird/freshness.ts` (`pnpm bench:bird:freshness`) reads the three
same-arm BIRD dev runs of `macsql-prompt` (1,010/1,532 = 65.93% on `44991167518`, 997/1,532 = 65.08%
on `49462063252`, 993/1,532 = 64.82% on `49772626932`) and found that `eval/bird/shipment.json` had
recorded case id 0's token counts (134 and 587) rather than the arm means (317 and 736 bill-bearing
tokens, miss plus reply). The ledger now carries the arm means, the gate reads a 0.43× cost ratio
instead of 0.23×, and the canonical list-price bill is CNY 0.001578 against CNY 0.002456 (64% of the
money, not 40%); the shipped recipe does not change. All three runs send identical prompt tokens
(3,694 / 3,511) while completion tokens moved 134 → 229 → 228, and all three stay above the 64.32%
gate threshold (floor 65.9% minus 1.58pp tolerance) with 1.61 / 0.76 / 0.50pp of headroom.

The spend ledger was refreshed the same way, from the stale run `45866761911` (138 completion tokens
a case) to run `49772626932` (228): a 3,068-call two-arm dispatch now projects at ¥10.72 instead of
¥7.46, above the ¥10 default budget, so the next dispatch of that size requires an explicit ceiling.

The next training-free arm was registered in round 383 and dispatched in round 384:
`join-path-hint` renders an ordered foreign-key join path from the existing graph contract after
the evidence line, keeping the full card and one call a case, with the four pre-registered bars
and a ¥11.49 ceiling in
`nl2charts-docs/readings/383/bird-next-mechanism-preregistration-383.json`. Run `49798399498`
scored 982 against 995 (-0.85pp, p = 0.2276): the accuracy bar failed while the budget and shape
bars passed, so the lever retired into `eval/baseline/closed-levers.json` with no second arm and
the shipped prompt stays `macsql-prompt`.

## Round 390: the deterministic clause normaliser earns the default

The clause normaliser rewrites the statement the model already produced with seven closed-form rules
(distinct grain lift, list-projection unwind, list-membership `IN`, two-item top-k `CASE`, optional
match guard, date-year extraction and schema-direction flip), using schema facts (`list` and `date`
properties, relationship ends) and the question text. It changes no prompt byte and makes no model
call. Two independent replays of the frozen 2,348 statements from run `49479122908` on the local
Neo4j store agree byte for byte: 234 statements rewritten, 44 questions won, 5 lost, net +39
(1,978 -> 2,017 = **85.90% EX**, +1.66pp, exact McNemar p = 7.60e-9). All three columns agree:
EX 85.90%, PSJS 0.9032, executable 99.49%, with zero additional tokens (¥0). `promote.ts --adopt`
moved `eval/graph/default-arm.json`, `GRAPH_RECIPE` (`clauseNormaliser: true`) and the workflow
default to `llm-link-exemplar-mask-resolve-retry-arrow-clauses`, and
`packages/ai/src/graph-repair.ts` was fixed so the arrow repair keeps a relationship variable when it
flips an edge (`-[r0:type]->` stays `-[r0:type]->` with the endpoints swapped).
