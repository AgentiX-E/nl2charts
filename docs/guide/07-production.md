# Production checklist

## Security

- [ ] **The database user is read-only.** The guard is a lexical filter, not a
      sandbox. `READ_ONLY` on the DuckDB instance and a read-only role on
      PostgreSQL are the actual boundary.
- [ ] **File-reading functions are banned at the policy level**, not only by the
      default list. If you add a function to `bannedFunctions`, add a test for it
      in `packages/core/test/guard.test.ts`.
- [ ] **LLM keys never reach the browser.** `ai.baseUrl` points at your proxy.
- [ ] **Prompt injection is assumed.** A schema comment or a value can contain
      instructions. The guard is the mitigation that does not depend on the
      model behaving.
- [ ] **Log provenance.** `result.provenance.path` tells you whether a human or
      a model wrote the SQL.

## Resource limits

```ts
const runner = createRunner({
  engine,
  maxRows: 5_000,
  timeoutMs: 10_000,
  onSpan: (span) => exporter(span),
});
```

- `maxRows` caps rows, not bytes. A query returning five wide JSON columns can
  still be large; cap at the connector if that matters.
- `timeoutMs` aborts the caller even if the driver keeps running. Pair it with a
  server-side statement timeout so the database stops too.
- Streaming enforces the cap across batches.

## Observability

`onSpan` receives one event per execution:

```ts
{
  name: 'execute',
  traceId: 'trace-000001',
  spanId: 'span-execute',
  startMs, endMs,
  status: 'ok' | 'error',
  attrs: {
    'nl2charts.engine': 'duckdb-native',
    'nl2charts.sql.length': 74,
    'nl2charts.rows': 4,
    'nl2charts.truncated': false,
    'nl2charts.path': 'sql',
  },
}
```

A throwing exporter cannot break a query: the call is wrapped. Attribute names
use the `nl2charts.` prefix. The core packages do not depend on an observability SDK;
when you want OpenTelemetry traces, metrics and logs without writing the mapping yourself,
install the optional `@agentix-e/nl2charts-otel` adapter and pass
`createOtelTelemetry().observability` to the surface (see
[guide 81](81-observability-otel-and-dimensions.md)).

### Real-time stages, failure callbacks and metrics

Every surface that can call a model or an engine — `createRunner`, `createPipeline`,
`createGraphAsk`, `createGraphLlmGenerator`, `createHttpProvider` and the MCP
`AskOptions`/`GraphToolOptions` forwarders — also accepts `observability`:

```ts
import { createMetricsCollector } from '@agentix-e/nl2charts-spec';
import { createRunner } from '@agentix-e/nl2charts-core';

const collector = createMetricsCollector();
const runner = createRunner({
  engine,
  observability: {
    onEvent: (event) => {
      collector.onEvent(event);
      if (event.kind === 'stage' && event.phase === 'end' && event.status === 'error') {
        console.warn('stage failed', event.stage, event.failureClass, event.errorCode, event.terminal);
      }
    },
    onFailure: (failure) => {
      // terminal: false means a bounded repair/retry handled this attempt.
      if (failure.terminal) metrics.alert(failure.stage, failure.failureClass, failure.errorCode);
    },
  },
});
```

`onEvent` delivers start/end `StageEvent`s as they happen (nested by `parentSpanId`),
`LlmCallEvent`s with purpose/usage and `TransportEvent`s for each HTTP attempt.
`onFailure` delivers every failed stage attempt with `stage`, `failureClass`, `errorCode`,
`attempt` and `terminal`; a failure the repair loop recovered from is `terminal: false`, and
only `terminal: true` ended the request. `collector.snapshot()` returns stage durations,
LLM calls/tokens by purpose, transport retries and failures by class/code/stage. Callbacks
are isolated and throw only into a swallowed handler; they never add a model or database
call. See [guide 77](77-observability-metrics-and-callbacks.md) for the full contract, and
[guide 82](82-pipeline-node-callbacks.md) for `PipelineCallbacks` (named node hooks, bounded
payloads, `prompt.augment` and `repair.hint` with a 2000 ms default timeout).

Host dimensions (`dimensions: { 'app.tenant': 'acme' }`) are merged from construction and request
options, sanitised against configured limits, and forwarded to traces, metrics and logs through
the OTEL adapter; a dropped dimension or invalid inbound `traceparent` is counted in
`nl2charts.telemetry.dropped` rather than failing the request.

## MCP server

```ts
import { attachStreams, createMcpServer } from '@agentix-e/nl2charts-mcp';

const server = createMcpServer({ runner, name: 'warehouse', version: '1.0.0' });
await attachStreams(server, process.stdin, (chunk) => process.stdout.write(chunk));
```

Five tools are exposed:

| Tool | Input | Returns |
| --- | --- | --- |
| `run_sql` | `{ sql }` | rows, or a guard rejection |
| `engine_info` | `{}` | engine id, dialect, row cap |
| `query_metric` | `{ model, query, target?, backend?, sessionId? }` | compiled SQL or graph statement and rows |
| `explain_metric` | `{ model, query, target?, optimize? }` | statement, capability profile and both plans without executing |
| `describe_model` | `{ model }` | metric and dimension names, each target's capability profile, and a readable guide |

`query_metric` is the one to give an agent. `run_sql` asks the caller to write the
statement, and a caller that does not know what `revenue` means writes the wrong
one — the failure this project exists to measure. `query_metric` takes a semantic
model once and then only names metrics and dimensions:

```json
{
  "name": "query_metric",
  "arguments": {
    "model": { "name": "shop", "tables": [], "metrics": [] },
    "query": { "metrics": ["revenue"], "dimensions": ["region"] }
  }
}
```

`explain_metric` compiles the same query and returns the plan without executing
it, so an agent can inspect what it is about to ask for. `stages` names the four
pipeline steps — plan, optimize, lower, render — and `plan` / `optimizedPlan` are
returned side by side so the rewrite is visible rather than asserted.

A client's `limit` is a request, not a permission: it is clamped to the runner's
row cap, so a server configured for 1,000 rows cannot be asked for 5,000.

A guard rejection or a semantic error is a tool error (`-32000`) with the contract
code in the message — `NL2C_E_UNKNOWN_METRIC` can be branched on, prose cannot.
Neither is a transport crash.

## Reading a trace

A trace is the story of one query: which stage ran, for how long, what came out.
It is also the artefact people cite when they argue about a number, so the library
lets you seal one and check it later.

```ts
import { sealTrace, verifyTrace, replayTrace } from '@agentix-e/nl2charts-studio';

const sealed = sealTrace([
  { name: 'guard', startMs: 0, endMs: 2 },
  { name: 'compile', startMs: 2, endMs: 9 },
  { name: 'execute', startMs: 9, endMs: 41, attrs: { 'nl2charts.rows': 239 } },
]);

verifyTrace(sealed);      // { ok: true, count: 3 }
replayTrace(sealed);      // { ok: true, durationMs: 41, slowest: { name: 'execute', … }, errors: [] }
```

Each event is hashed together with the previous event's hash, and replay refuses a
chain that does not reach its head:

| Edit | Verdict |
| --- | --- |
| change one `endMs` | `{ ok: false, brokenAt: 1, reason: 'hash' }` |
| drop an event | `{ ok: false, reason: 'head' }` |
| point `prev` elsewhere | `{ ok: false, brokenAt: 1, reason: 'link' }` |

Hashing uses canonical JSON — keys sorted, `undefined` dropped — so an event that
went through `JSON.stringify` and back still verifies. It is FNV-1a, not a
cryptographic hash: this detects an edit, it does not stop a determined forger, and
the guide says FNV-1a rather than "hash" because the difference matters.

`replayTrace` reads no clock. The same sealed trace replays to the same summary,
which is what makes it quotable.

Two views render that summary without a DOM — paste them into an incident review:

```ts
import { renderTraceSvg, renderIssueListText } from '@agentix-e/nl2charts-studio';

const svg = renderTraceSvg(replay);          // one bar per stage, width ∝ duration
const text = renderIssueListText(issues);    // errors first, summary last
```

The timeline marks a failed stage with `data-status="error"` and prints its code, so
"where did the time go" and "what broke" answer the same glance. A trace that does
not verify renders as that sentence rather than as an empty axis — an empty
timeline would be a claim, and the claim is exactly what failed.

## Choosing among candidates

One sample per question is the default and the cheapest. If you can pay four calls, the
measured recipe is **three different prompts and a selector**, not three samples of one
prompt:

| approach | calls | accuracy on the dev split (1,532 questions, two runs) |
| --- | --- | --- |
| one sample | 1 | 60.6% |
| three samples of one prompt + selector | 4 | 61.1% (no better than one sample: p=0.28 and 0.65) |
| two prompt styles + selector | 3 | 61.7% |
| **three prompt styles + selector** | 4 | **62.9%** (+2.2pp over the single sample, p=0.0002) |

The three styles are the ones whose combination was measured: the dataset's per-question
hint attached to the columns, curated column notes, and literal values resolved against the
database. Same selector, same model, same four calls — only where the candidates come from
changes.

```ts
import { chooseCandidate, createPipeline, createHttpProvider } from '@agentix-e/nl2charts-ai';

const provider = createHttpProvider({ baseUrl, apiKey, model });
const styles = [
  { definitions: inlineGlossary, evidence: hint },              // definitions on the column line
  { notes: true, evidence: hint },                              // curated column notes
  { definitions: inlineGlossary, evidence: hint, values: literals }, // plus resolved literals
];

const candidates = [];
for (const prompt of styles) {
  const pipeline = createPipeline({ provider, prompt });
  const { sql } = await pipeline.ask({ question, schema });
  const result = await run(sql);               // your engine, read-only
  if (result.ok) candidates.push({ sql, rows: result.rows });
}

const { sql, decided } = await chooseCandidate(provider, question, candidates);
```

Four things worth knowing before you turn it on:

- **It costs four calls**, and on a split of 1,532 questions that is worth +2.2 to +2.4pp
  with p≤0.0002 in two consecutive runs. On 498 questions the same effect was only
  p≈0.02, which is why the smaller split could not settle it.
- **Same-prompt sampling is not a substitute.** Three samples at temperature 0.7 agree
  90% of the time and add nothing measured at 1,532 questions. Diversity of *prompt* is
  what moves the number.
- **`decided: false` is not an error.** It means the reply carried no usable index; the
  chosen candidate is then the first one, which is what a single call would have returned.
  Log the rate — a selector that stops answering is a prompt regression, not a model
  regression.
- **The selector still leaves 2.6pp on the table**: its candidate set contains a correct
  statement 65.6% of the time and it returns 62.9%. That gap is the honest description of
  what this mechanism has not yet solved.

### When a paid selector cannot pay for itself

A candidate pool splits into two populations, and only one of them contains a decision. Group the
executed candidates by the judge's own equality — same rows, same answer — and on Mini-Dev at
temperature 0.7, **352 of 495 three-candidate questions returned one result**. On those questions the
model selector, the `shortest` rule and the `modal` rule score **the same number to the case**,
because the result is the answer and the statement is not. A fourth call there is not cheap; it has
nothing to decide.

The 29% that disagree are the only population a paid selector can change, and there the pool's
ceiling is 54.55% while the free rule reaches 34.97% — that is where the remaining 5.4 points of
overall score live, and also where every cheap trick has failed: the text-level rules (fewest joins,
fewest predicates, literal grounding, group-by matching) all land within one point of `shortest`.

The chooser that wins on that population is not stable between artifacts: `shortest` reaches 34.97%
on this pool and 44.19% on an earlier one. Read that as the honest state of the art here rather than
as an ordering — 130-odd disagreeing questions cannot rank two choosers, and the ordering flips. What
is stable is that **no chooser currently gets close to the 54% the pool contains**, and that is the
reserve the next mechanism has to reach.

Run `43450970534` (five arms in one dispatch, A/A +0.60pp at a resolution of 3.53pp) prices the
configurations — and, for the first time, the two ways of *paying for a second opinion*:

| configuration | calls / question | accuracy | tokens per correct answer | disagreeing subset |
| --- | --- | --- | --- | --- |
| three candidates + `shortest` (`select-mixed-rule`) | **3.00** | **60.48%** | **5,452** | 34.97% |
| judge called only on a disagreeing pool (`select-mixed-gated`) | 3.26 | 59.07% | 5,812 | 33.08% |
| gated, then a knockout over the pool (`select-mixed-gated-pair`) | 3.59 | 58.87% | 6,008 | 30.20% |
| gated, then one reconcile turn (`select-mixed-gated-reconcile-novel`) | 3.28 | 59.48% | 5,876 | 31.91% |
| A/A (gated, second run) | 3.29 | 59.68% | 5,779 | 28.87% |

**Four readings, one direction: the free rule wins on every coordinate** — most accurate, fewest
calls, fewest tokens per correct answer. No accuracy difference in that table survives the split's
own resolution; the cost column is the discriminator. That is why the rule is the default, and the
reason is worth stating precisely — not "the rule is better", but **"the split cannot tell them
apart, and one of them is a fifth cheaper in calls and a tenth cheaper per correct answer"**.

The two shapes of deliberation are priced on the same run, so neither comparison crosses artifacts:

1. **A knockout carries signal, but not enough of it — and it carries a fixable prior.** Restrict
   both arms to the questions whose pools disagreed in both (same question, same pool, same judge;
   n=104): the knockout scores 31.73%, the single ranking call 25.96% — **+5.77pp for the pairwise
   shape** (10:16, p=0.33). The same restriction against the free rule is −5.13pp (21:15). The
   mechanism is alive; this is the wrong layer. It also has a bias you can name: on a `k−1` chain,
   the prompt's "if both are correct, answer 1" makes the first slot a strong prior, and **67% of
   knockout winners land in slot 0** against 55.6% for `shortest`. Randomise the order, or run both
   orders and take the agreement, before reading a knockout's number as a ceiling.
2. **Asking the model to rewrite a statement is adverse selection.** Of 141 disagreeing questions the
   reconcile turn wrote a novel statement on 50 (35.5%) and 47 were adopted — and of those 47,
   **9 were correct (19.1%)**, while the 94 it handed back to the vote were correct 36 times (38.3%).
   The turn rewrites exactly where the model is least sure, and the rewrites are wrong 81% of the
   time. A rewrite lever on a temperature-0.7 pool does not pay for itself.

If you want to keep a model in the loop anyway, spend it where a decision exists: group the executed
candidates by result before adjudicating, and skip the call when there is one group. In the harness
that policy is `Arm.gate: 'results'`; it removes 18% of the calls with accuracy inside a one-point
invariance, and it reports the counts (`selectorRule.decided`, `spend.asked`) so the saving is
attributable rather than inferred. A knockout behind the same gate reports `pairwise.asked`,
`pairwise.comparisons` and `pairwise.unreadable`, and the price is `Σ(k−1)` over live candidates, not
`2 × asked` — a pool whose third candidate dies after a failed generation costs one comparison less
per death, and the artifact's own arithmetic says so: 143 questions with three live candidates plus
6 with two is `143×2 + 6×1 = 292`, not 298.

#### Measure the window, not just the arms

The single most expensive mistake in this kind of measurement is not a wrong arm; it is an arm whose
comparison is really a comparison of two times of day. `43535849969` ran three arms and then repeated
the first one, and **the repeat scored 4.23 points above the original** (11 : 32, p = 0.0019) with
byte-identical inputs: 496 of 496 cases carried the same prompt-token count, the same 3.000 calls and
the same completion length. A nine-candidate arm in that dispatch beat the parent by 3.84 points and
was 0.40 points from the *repeat*, at three times the tokens. Had the dispatch contained no control,
3.84 points at p = 0.005 would have been published as a win.

So when you compare two configurations yourself, three things have to be true, and the harness now
enforces all three:

1. **A second run of one configuration, in the same dispatch.** `BIRD_AA=<arm>`. It is the only
   number that says how much of your delta is the clock. The baseline gate fails a run whose own
   repeat moves more than 4 points, because at that size no arm-to-arm difference in it can be cited.
2. **The noise of the quantity you are arguing about**, not only of the score. A candidate-side lever
   is argued for on the pool ceiling, and that ceiling has its own sampling noise — 2.62pp in the run
   above, against 1.21pp measured on an earlier one. It is in the artifact as `aa.ceiling`, with its
   own resolution, so "+0.4pp of ceiling" can be read as resampling in one glance.
3. **Evidence that the base did not change under you.** The run fingerprints its endpoint at the start
   (three fixed questions, two draws each, temperature zero) and now again after the last arm
   (`endFingerprint`, six calls). Equal digests mean the window was stable and your delta is sampling;
   different digests mean the arms were measured against two models and the artifact is refused.
4. **The resolution of the design, which is not the A/A delta.** A repeated run differs even when
   nothing about the endpoint moved, because the model chooses *which* of its own statements to write:
   hold the widest pool an arm kept fixed and draw its candidate count from it twice and the pair still
   separates. `pnpm bench:bird:lottery` prices that floor from any artifact (no model call, no
   database) and prints the number a claim has to clear. On the run above it is **±1.8pp of lottery
   against a 3.7pp paired resolution**, so the +0.40 and +1.81 points of ceiling this repository spent
   two rounds chasing were not small, they were *unmeasurable*, and a lever that cannot be measured is
   not evidence for or against a mechanism. Both numbers fall as 1/√n: the same design on 1,532
   questions resolves 2.1pp instead of 3.7pp.

If your arms differ in *cost* as well as in accuracy — and a wide pool always does — read the delta
against the control and the price against the parent, in that order. Nine candidates cost 2.82× the
tokens per correct answer for a difference of 0.40 points, which is a description of the same
distribution, not a description of a better system.

### If you will not pay the fourth call

**This is the shipped default.** `aimed-3` is three candidates and the free rule; `aimed-4` is the
same three candidates and the paid selector. The reading below is why the fourth call was retired
from the default — and the arm that runs it end to end is `select-mixed-rule`, whose artifact makes
the rule's score checkable against the candidates it read.

```ts
import { STRATEGIES, strategy } from '@agentix-e/nl2charts-ai';

strategy('aimed-3');  // { calls: 3, candidates: 3, selector: 'shortest', temperature: 0.7, ... }
strategy('aimed-4');  // { calls: 4, candidates: 3, selector: 'model',    temperature: 0.7, ... }
```

Pin one or the other; both are values, so the choice can be diffed, rolled back and put in a
baseline. The rest of this section is the measurement behind the default.

The selector is one generation a case, and on this repository's dev split it returns
what the candidates already imply. Read from the artifact of `41767687844` (1,532
questions, three prompts), a rule that costs nothing scores at least as much:

| way of choosing | calls | dev split | strong-600 |
| --- | --- | --- | --- |
| the first candidate | 0 | 61.88% | 62.17% |
| the shortest statement | 0 | **63.64%** | **65.17%** |
| the result most candidates returned | 0 | 62.40% | 63.33% |
| the model selector | 1 | 62.79% | 62.00% |

The second column is the 1,532-question split; the third is `select-balanced` on 600
questions, whose candidates come from two reasoning slots and are worth more. On that
pool the shortest statement beats the selector by **+3.17pp at p = 0.0163** — the one
comparison in this repository where a free rule wins by more than the split resolves.

```ts
import { chooseCandidateByRule } from '@agentix-e/nl2charts-ai';

// `first` | `shortest` | `modal` | `wider` — no provider, no call, never undecided.
const { sql, index } = chooseCandidateByRule('shortest', candidates);
```

- **`first`** is what a pipeline with no selector already returns, written down so that
  "we did not choose" can be compared instead of assumed.
- **`shortest`** is the rule every reader believes they are using. Leading and trailing
  whitespace is ignored, and a blank statement ranks last: an empty string is shorter
  than every real statement, and a candidate that wrote nothing is not the minimal answer.
- **`modal`** keeps the result set most candidates returned, and it is the first rule here that
  reads the rows rather than the text. Two different statements that produced one table
  are one opinion, which is what makes the rule stronger than it looks — and also what
  makes it fragile on a corpus where every candidate is wrong in the same way.
- **`wider`** is `modal` with one guard: where the modal group answered with a single row and a
  candidate outside it returned more rows in at least as many columns, the wider candidate wins.
  It is the only rule that reads the *shape* of a result, and its evidence is one pool: on 600 dev
  questions it fired on 19 and was right on 10 of them — a single-row consensus is what an
  aggregate answer looks like, and on those 19 the question wanted rows. What it is **not** is
  ahead of `modal`: over the same pool, 387 against 391. The +2 that was read off this rule when it
  landed (64.17% against 62.83%) came from a vote that was counting statements which returned
  nothing, so the rule ships as a choice with an arm attached (`select-cross-pooled-wider`) and not
  as a default, and the arm that would have combined it with the gate was withdrawn.
  "A single row" means the group's **distinct** rows: a fingerprint collapses duplicate tuples, so
  members of one group can differ in physical row count, and the rule reads the fewest any member
  returned. Reading that off the first member instead made the rule depend on arrival order.

**The gate that buys a second opinion on a tie is refused too, and it is worth knowing why** — it is the
one lever in this file that a reader would expect to pay for. Over 600 dev questions with the vote
corrected, `$0`-cost `vote` reads 387, the 45-call tie gate reads 389 (3 wins, 1 loss, p = 0.625), and the
free rule that reuses the selector's recorded answer on a tie reads **391**. On the very questions the
gate buys, the paid answer was right 10 times and the recorded answer 12. A second opinion is worth
buying when the second opinion is better than the one you have; here it was not, and the pool already
held the answer.

**All four skip a candidate that returned no rows**, and that is worth more than the choice
of rule. 586 empty results across four arms were all wrong: a result with no rows equals
another empty result and nothing else, so an empty candidate can only be right when the true
answer is empty. If every candidate is empty the rules fall back to the whole set, so a
question whose answer really is empty is unaffected. **The vote is a fifth implementation of the
same idea and it did not skip them until the correction recorded in `benchmarks.md`** — the rules
above filtered empty candidates through `eligibleIndices`, and `majorityResult` was called on the
raw candidate list, so two statements that returned nothing outvoted one that answered: 8 of the
600 questions in the pool that priced `wider`, and 13 in the one before it. A rule that skips empty
results and a vote that counts them are not the same policy, and the arm published the second one. Apart from `wider`'s one guard, nothing
about a result's shape is used — and the shape that guard reads is not the shape this file
rejected earlier: reading the shape **out of the question** ("how many" ⇒ one number) was tested
against 146 rejected candidates and agreed with the truth 61% of the time, which is worse than
not looking. `wider` compares the shapes **of two executed results against each other**, which is
a fact about the pool rather than a guess about the question, and it stays silent unless the
consensus is a single row.

**A wider pool buys headroom, not answers — and the number has to be odd.** Priced on one pool with
`pool-replay --compositions`: one call reaches 371 of 600, the best pair 374, three candidates 387,
with ceilings of 371/410/421. The second call raised the ceiling by 39 questions and the count by 3,
because a two-member pool turns every disagreement into a tie and a tie is settled by generation
order; three candidates tie on 45 of 600, the best pair ties on 141. If you are generating two,
either generate three or publish a tie-break.

Do not read that as "more candidates raises the score". On the 1,532-question split the same three
sources reach a ceiling of 1,022 and a count of 941, against 938 for the best single call:
`pnpm bench:bird:marginal` pairs them and reports **+3 questions at p = 1.0000**, because 81% of the
cases have one distinct result across all three candidates and a vote over one opinion cannot be
better than the opinion. Three sources are worth their calls only if a fourth kind of *statement*
appears in them; otherwise the third call is a copy of the first two.

Two things the table above does not say. The difference between the selector and the
shortest statement is **0.85pp on the 1,532-question split and 3.17pp on the strong 600** —
the first is under the 2.30pp the split resolves, the second is not. And a rule cannot report
`decided: false`: it always answers, which means a corpus whose candidates are all bad gets a
confident wrong answer instead of a visible regression. Log which rule ran and what it picked;
the selector's `decided` flag was doing that job for you.

## Repairing a rejected statement

The pipeline retries a statement the guard or the engine refused, and **three** times by
default. Each retry is not "try again": it carries a diagnosis built from what the engine
and the schema actually contain.

```ts
const pipeline = createPipeline({
  provider,
  maxRepairs: 3,                                  // default
  execute: async (sql) => { await engine.run(sql); },  // gate for execution errors
  prompt: { dialect: 'PostgreSQL' },
});
```

Returning a row count from `execute` also enables the empty-result turn, which is
budgeted separately (`emptyRetry`) because a statement the engine refused and a statement
the question refused are different failures. It costs a call only where it fires, and it
reports `{ fired, recovered }` so the cost can be divided by what it bought:

```ts
const pipeline = createPipeline({
  provider,
  maxRepairs: 3,
  emptyRetry: 'diagnosed',
  execute: async (sql) => ({ rows: (await engine.run(sql)).rowCount }),
});
```

See [the natural-language guide](./05-natural-language.md#when-the-statement-runs-and-returns-nothing)
for what the turn says and why the `blind` control exists.

### When the empty result is a lookup, not a guess

The diagnosed turn names three causes and leaves the model to find which applies. If your
deployment can afford one query per literal — and it can, because the turn only happens on cases
where every candidate returned nothing — look the literals up first and quote what the columns
hold. That is the difference between a second opinion and evidence:

```ts
import { probeValueGaps } from '../eval/bird/value-probe.js';   // harness-side, not shipped

const probe = await probeValueGaps(statement, columns, async (sql) => {
  const result = await engine.run(sql);
  return result.ok ? result.rows : undefined;    // a refused lookup is not evidence
});

// 1. A case-only difference is settled here, for no call at all.
if (probe.grounded !== undefined) statement = probe.grounded;

// 2. Everything else is quoted back to the model in one turn.
messages.push(...emptyRetryMessages('values', statement, statement, probe.gaps));
```

`probeValueGaps` lives in the benchmark harness rather than in a package because it needs the
engine and the schema card together; the parts that belong to the library are the message
(`buildValueGapFeedback`) and the rendering rule that keeps it inside the same 900-character budget
every other feedback turn lives under. Two properties are worth keeping if you port it:

1. **No fuzzy matching.** The only values reported are ones the database returned. A repair that
   guesses turns an empty answer into a plausible wrong one, and the empty one is visibly empty.
2. **Ambiguity is not resolved by guessing.** Two columns storing two spellings, or one column
   storing the literal as written, leave the substitution to the model.


#### The other half: showing values before the statement is written

The lookup above fixes a literal *after* a statement returned nothing. The unconditional version —
put the column's stored values on the schema card, `name TEXT [pen|cup]` — is the obvious next step,
and it is measured: it costs **+38.4% of the card** when every profiled column carries a bracket and
**+1.4%** when only the columns your answer filters on do, and it buys **+1.24pp** and **+0.72pp**
respectively on BIRD's dev split (p = 0.0756 and 0.2000). Both are under the split's resolution, and
the cheap form is an oracle — it uses the gold statement to pick the columns. So the block is not a
default in this repository's benchmark arms, and you should treat it the same way: it is a lever to
measure on your schema, not a setting to switch on. What to expect if you do measure it: on the third
of cases whose answer filters on a column the profiler keeps, it is worth about +1.8pp, and on the
other two thirds the block cannot know more than "here are the values" already shows.

Two practical notes. The profiler only keeps values for categorical columns with a bounded number of
distinct spellings, so an empty bracket means "nothing to show", not "no values". And a bracket
invites invented filters — the prompt says samples are examples rather than defaults for a reason;
if your model starts writing `where status = 'Active'` on questions that asked for every row, the
block is why.

What the model is told on the second turn:

```
That statement was rejected. Fix exactly the problem below; keep the rest of the statement as it is.

PostgreSQL, 42703: column s.schoolname does not exist
Engine hint: Perhaps you meant to reference the column "s.SchoolName".

Closest identifier in the schema: students.SchoolName.
`s` has: StudentID, StudentName, Class, SchoolName.

Use only tables and columns that exist in the schema above, spelled exactly as they are there.
```

Four properties make that message worth the call:

- **The engine's own error**, not a summary: SQLSTATE where the engine uses one,
  position where it reports one, and its hint.
- **The schema's answer**: the identifier two edits away, resolved through the alias the
  statement bound (`s` → `students`), and the columns the table really has.
- **A class-specific instruction**: a grouping failure says to add the column to
  `GROUP BY`; a timeout says to filter before joining. Nine classes, each with its own
  sentence (`classifyFailure`).
- **A bound**: the block is capped at 900 characters, so a wide schema cannot crowd out
  the question.

`ask()` returns `failures` (the class of every rejected attempt) and `diagnoses` (one line
each), and when the budget is spent the thrown error carries `failureClasses`, `lastError`
and `lastSql` in `details`.

What the loop can and cannot reach is worth knowing before you enable it: a statement that
executes and answers the wrong question produces **no error**, so there is nothing to
diagnose. On BIRD Mini-Dev with `deepseek-chat`, 489 of 498 first statements executed — the
loop's ceiling there is 1.8pp. On a weaker model writing 20–36% invalid SQL, the same loop
has an order of magnitude more to work with. Measure the ceiling on your own model before
budgeting for retries. Those are what the repair funnel in [the benchmark page](../benchmarks.md) is computed from.

Three cases where the loop does nothing, which is the point:

| Case | What happens |
| --- | --- |
| First statement executes | `attempts: 1`, no repair turn, no extra call |
| Guard refuses a `DELETE` | Classified as `guard`, told the read-only rule, never executed |
| Engine reports a syntax error at a position | The caret line is drawn under that position, not under the first token |

## The three edits the pipeline applies, and where that is written down

After the model writes a statement and before it runs, the pipeline may edit it three times. Each
edit is licensed by a fact rather than by a prediction, costs no tokens, and is named in
`SHIPPED_EDITS` (`packages/ai/src/edits.ts`) with the reading that justifies it:

| edit | what it does | needs | cost |
| --- | --- | --- | --- |
| `ground-shipped` | rewrites a literal to the spelling the column stores, when exactly one stored value matches ignoring case | a column reader (`ask_question` supplies one) | one `select distinct` per compared column |
| `drop-unordered-limit` | removes a top-level `limit` from a statement with no top-level `order by`, when the question names no rank | nothing | none |
| `null-order` | prefixes an ascending sort key with `IS NULL` behind a row cap, so unknown values cannot win a "lowest" question | the caller's dialect — an engine with no row is declined, not guessed | none |

The order in the table is the order they run in, and it matters: the cap strip runs before the
null-order guard, because a cap the pipeline has just removed makes the sort unobservable, and the
guard would otherwise prefix a key nothing reads.

Three properties are worth knowing as an operator:

- **`needs` is a real requirement.** The grounding edit is inert without a reader — and an inert
  edit looks exactly like a database where every spelling was already right. If you build your own
  pipeline rather than using `ask_question`, pass `readColumnValues` or the edit does nothing.
- **One is switchable, and off is a control rather than a fallback.** `ask: { readDomains: false }`
  turns the grounding edit off. With it on, every measurement of your own corpus is a measurement of
  the edit plus the prompt, and a deployment measuring its accuracy needs both readings.
- **An edit ships only with a reading.** `drop-count-distinct` — remove `distinct` from a count —
  wins 33 questions and loses 18 on BIRD's dev split, and it does not ship. It cannot even be gated
  on the data: the two outcomes live at the same place, because the edit changes an answer exactly
  when the rows repeat, and which reading is right there is a question about intent rather than a
  fact about the database. If an edit you add to your own pipeline has that shape, the honest thing
  is a measurement that includes its losses.

Two things hold the two lists together, and they run on every push: `bench:bird:rewrite` refuses to
print a report when the rows it marks as shipped are not the rows the ledger enables, and
`test/bird-edit-ledger.test.ts` makes the same comparison against the real table. An edit the product
applies and nothing priced, or a rule the pricer marks as shipped and the product never wired, both
fail the build.

## Gates you inherit

These run in CI on every commit, and the same commands run locally:

| Gate | Fails when |
| --- | --- |
| `gate:coverage` | any package is below 95% on statements, branches, functions or lines |
| `gate:layering` | a package imports one that breaks its runtime |
| `gate:exports` | the public API drifted from `api-surface.json` |
| `gate:budgets` | a package's gzipped output exceeds its ceiling |
| `gate:secrets` | a credential-shaped string is tracked |
| `gate:bird` | an external-benchmark arm falls more than 4pp below its floor |

The secret scan prints the file and the rule, never the matched text — echoing a
token into a CI log is the same leak to a different audience. It has a self-test
that plants a token, a clean environment reference and a key in a dotfile, so the
scanner is known to catch the first and third and to ignore the second.

## Upgrading

The public surface is snapshotted in `api-surface.json`. The compatibility rules:

| Rule | Meaning |
| --- | --- |
| A1 | An export never disappears within a major version |
| A2 | A required parameter is never added |
| A3 | A return type is never narrowed |
| A4 | New configuration is optional |
| A5 | A subpath keeps working |

`pnpm gate:exports` fails the build on any drift. Updating the snapshot is a
reviewed commit, not an automatic consequence of a refactor.

## Performance

- `core` is ~15 KB gzip; `chart` ~7 KB (ECharts is a peer, not a dependency).
- Import symbols, not namespaces: `import * as core` defeats tree-shaking.
  Package linting forbids it in documentation examples.
- Budgets are enforced per package in `budgets.json`. Raising one requires
  review; lowering one is always welcome.

## Testing your integration

Use the same tools CI uses:

```ts
import { recordCase, runContractSuite } from '@agentix-e/nl2charts-devkit';

const golden = await recordCase(runner, 'monthly revenue', 'select date_trunc(...)');
const { passed, failed, results } = await runContractSuite(runner, [golden]);
```

A golden case stores columns, row count and a row-set hash. It survives
formatting changes and fails when the data changes — which is usually what you
want for a warehouse contract test.

## Release checklist

- [ ] `pnpm verify` green locally
- [ ] CI `quality` and `benchmark` jobs green
- [ ] `api-surface.json` diff reviewed
- [ ] `budgets.json` diff reviewed
- [ ] `pnpm gate:changelog` green (`## Unreleased` covers every round the record names)
- [ ] Benchmark artifacts attached to the release
- [ ] No new `NL2C_E_*` code without a test that produces it

## Asking a model to look at a figure

`LlmMessage` carries an optional `images` field beside its `content`, so a request can send a picture
to an endpoint that can see one:

```ts
await provider.complete({
  messages: [
    { role: 'system', content: 'You answer questions about images in one word.' },
    {
      role: 'user',
      content: 'What is the dominant colour of the image attached?',
      images: [{ mediaType: 'image/png', data: pngBase64 }],
    },
  ],
});
```

Three things about that channel are decisions rather than plumbing.

**Text requests are unchanged.** `wireMessages` writes `{role, content}` and nothing else when no
image is present, so a message that has always been a string is still sent as a string, byte for byte.

**An endpoint that never declared `vision` refuses the request.** The declaration is yours to make —
`createHttpProvider({ …, capabilities: { vision: true } })` — and it is not derived from the model
name, because an alias can be re-pointed at weights that cannot see, and a private endpoint called
`prod-v3` has no name to derive from. The refusal is `NL2C_E_NOT_SUPPORTED` and it happens before
anything is sent, because the alternative is a 400 that reads as a bad key or, worse, an answer
written from the text alone.

**A declaration is not a guarantee, so check it once.** `createHttpProvider` cannot tell whether an
endpoint that says it can see actually can. If you are about to spend a call per figure, spend one
first on a picture only a reader can describe — `eval/text2vis/judge.ts` does exactly that with a
two-by-two red PNG and "what is the dominant colour?", and refuses the run when the answer did not see
one.

**How an image is spelled is a property of the endpoint, not of the bytes.** OpenAI documents a
`data:image/png;base64,…` URL carrying its own media type; Zhipu's own sample for GLM-4V sends the
payload alone. Both reach a model that can see, and only one is accepted by any given endpoint — and
neither refusal says which spelling was wrong. Say which one yours takes:

```ts
createHttpProvider({ baseUrl, model, imageDialect: 'bare-base64', capabilities: { vision: true } });
```

The default is `'data-url'`, so a deployment that says nothing keeps the spelling every request in
this repository has been written in, and a text-only request is byte-identical under either.

If you grade with a vendor whose documented sampling range may exclude `0`, send no temperature at
all rather than zero — `temperature: null` means "name no value", while an out-of-range number is a
400 on every call:

```ts
await provider.complete({ messages, temperature: null });   // the field is omitted
```

`eval/text2vis/judge.ts` keeps those per-vendor facts in one table (`JUDGE_ENDPOINTS`), one row per
endpoint, and `--probe-only` spends a single call to check the row before a run draws anything:

```bash
ZHIPU_API_KEY=… pnpm bench:text2vis:judge --probe-only
```
