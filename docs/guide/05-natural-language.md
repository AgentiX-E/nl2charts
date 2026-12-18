# Natural language

The `ai` package is the only place a model is called. It produces SQL; it never
executes it. Execution stays behind the guard in `core`.

## Bring your own provider

`createHttpProvider` talks to any OpenAI-compatible `/chat/completions`
endpoint:

```ts
import { createHttpProvider } from '@agentix-e/nl2charts-ai';

const provider = createHttpProvider({
  baseUrl: '/api/llm',          // your server, which holds the key
  model: 'your-model',
  timeoutMs: 30_000,
});
```

> **Never put a vendor URL and a key in browser code.** `baseUrl` must point at
> your own proxy. The library cannot enforce this; your build pipeline must.

The provider maps failures onto contract codes. The split that matters is
whether the same request could work later: an outage is worth retrying and a
refusal is not.

| Situation | Code |
| --- | --- |
| Network error, timeout, 408, 429, 5xx | `NL2C_E_LLM_UNAVAILABLE` |
| 4xx the endpoint will refuse again — wrong model name, bad key, a field it does not accept | `NL2C_E_LLM_REJECTED` |
| Body is not JSON, parses to something that is not an object, or has no content and no budget to blame | `NL2C_E_LLM_INVALID_RESPONSE` |
| The reply was cut at the answer budget with nothing in it — `finish_reason: length`, empty content | `NL2C_E_LLM_TRUNCATED` |

The last row is the one worth reading twice. A truncation is not an outage and
not an invalid response: the endpoint answered, and the number this library
named — `capabilities.maxOutputTokens`, or the `maxTokens` you passed — was too
small for what it had to say. A reasoning endpoint spends that budget thinking,
so a cap sized for the answer alone can leave nothing to write into. The
provider answers it by asking again with **double the budget**, up to
`capabilities.answerBudgetCeiling` and at most `budgetEscalations` times (two by
default), and only the code travels if every attempt is cut too. Raising a
budget costs nothing unless the model uses the room, because `max_tokens` is a
limit rather than a reservation — and the tokens the discarded attempt spent are
still reported in `usage`, because the endpoint billed them.

A `NL2C_E_LLM_REJECTED` carries the endpoint's own sentence in
`details.detail` when the body had one, so the error reads
`llm refused the request with 400: Unsupported value: 'temperature' does not
support 0 with this model` rather than `llm returned 400`.

### Retries, and why they are spread

A 429 or a 5xx is retried inside the provider, so a batch job does not report a
busy endpoint as a low accuracy. The default is **no retry** (`retries: 1`):
turn it on where a transient failure would otherwise cost you a case.

```ts
const provider = createHttpProvider({
  baseUrl: '/api/llm',
  model: 'your-model',
  retries: 3,          // attempts for a 429 or a 5xx; 1 means no retry
  retryDelayMs: 500,   // base for the exponential backoff
  retryJitter: 0.5,    // default: each wait is drawn from [0.5d, d]
});
```

The spread matters more than the backoff when you run several calls at once. A
rate limit is a fact about the endpoint, so every caller in flight meets it in
the same instant — and without a spread they also *retry* in the same instant,
at the same doubled delay, and are refused by the limit that refused the first
attempt. Six calls at concurrency six then read as "the provider is down" when
the provider is only busy. `retryJitter: 0` restores the exact
`d, 2d, 4d…` timing; a `Retry-After` header is never spread, because there the
endpoint has stated its own window.

## Running on a model we did not benchmark

Every reading in the benchmark table was taken on one backbone. If you point
this library at a different model, here is what is measured, what is not, and
what you have to decide.

**What still works without configuration.** The repair loop — execute, diagnose
the engine's error, send the diagnosis back — is not tuned to a model. On
`glm-4-flash`, which writes far more invalid SQL, three diagnosed repairs were
worth **+6.4pp** (30.1% → 36.5%, sixteen cases won and none lost, p<0.0001) at
0.63 extra calls per case. The weaker the model, the more the loop is worth:
on DeepSeek only 12 of 498 first statements fail to execute, so its entire
repair ceiling is 2.4pp.

**What costs accuracy.** Two things, and neither is the vendor:

1. *Levers selected for a stronger model.* Adding the dataset hint to
   `glm-4-flash` made its execution failures **worse**, 20.9% → 36.5%. More
   context is not more capability. If a model binds columns badly, a longer
   prompt is a longer wrong prompt.
2. *A candidate the prompts were not written for.* Feeding a second model's
   statement into the selector raised the ceiling by 2.7pp and lost 1.11pp,
   because the selector threw away 75 of the 1,018 winnable cases instead of
   17.

**What breaks silently.** Readers, not accuracy. `parseSelection` returns `-1`
when a reply is not a bare choice, and the caller keeps candidate one; the
decomposition reader counts zero steps; the audit reader counts zero omissions.
Each of those is "the mechanism did not run", which reports as a lower score
rather than an error. `replyShape` and `formatProfile` read that off the replies
themselves and every run's artifact carries the aggregate:

```ts
const { report } = await runBird({ /* … */ });
report.arms[0].format; // { replies: 496, fenced: 'always', index: 'sometimes', … }
```

`index: 'never'` means the selector cannot read this model — stop paying for it
before you read its score as a verdict on the model.

**What you may have to tell us.** A reasoning model that only accepts its own
default answers `temperature: 0` with a 400. Pass `null` and the field is not
sent at all; that is different from `undefined`, which sends zero:

```ts
const pipeline = createPipeline({ provider, temperature: null });
```

`retries` and `retryDelayMs` on the provider are worth raising for a model with
a tight rate limit — a 429 retried inside the provider is a call, and a 429
returned to the caller is a failed case.

**The answer budget is a floor, not a ceiling.** A reasoning model can spend the
whole `max_tokens` on deliberation and return nothing, which reads as
`NL2C_E_LLM_TRUNCATED`. The provider asks again with double the budget before it
gives up, so the number to declare is the largest one your endpoint accepts:

```ts
const provider = createHttpProvider({
  baseUrl: 'https://api.example.com/v1',
  model: 'my-reasoning-endpoint',
  capabilities: { family: 'reasoning', maxOutputTokens: 8192, answerBudgetCeiling: 32768 },
  budgetEscalations: 2, // the default: 8,192 → 16,384 → 32,768, then stop
});
```

Two numbers rather than one because they answer two questions: `maxOutputTokens`
is how much you are willing to pay for a *typical* answer, and
`answerBudgetCeiling` is the largest request the endpoint will accept. Leave the
ceiling out and no escalation happens — a guess above an undisclosed limit
trades a truncation for a 400, and a truncated reply is at least a reply.

**Choosing the mode by request, not by model name.** If your endpoint serves a
thinking and a non-thinking mode under one model, say which one you want instead
of picking an alias for it:

```ts
const provider = createHttpProvider({
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: process.env.LLM_API_KEY,
  model: 'deepseek-flash',
  capabilities: { thinkingSwitch: true },
});

const pipeline = createPipeline({ provider, thinking: false });
```

The field is sent as `thinking: {type: 'enabled' | 'disabled'}` **only** when the
endpoint declared `thinkingSwitch`. On any other endpoint it is removed and counted
in `samplingOmitted.thinking`, because both silent outcomes are worse than an error:
an endpoint that ignores the field answers 200 and your report describes a run that
did not happen, and one that rejects it answers 400 that reads as a bad key. Declare
it only if the vendor documents the field — the default is "not served" on purpose.

## A thinking mode is not a bigger model

Two model names in one API are often **one set of weights and two decoding modes**, not two sizes. On
DeepSeek, `deepseek-chat` is the non-thinking mode of V4-Flash and `deepseek-reasoner` is its thinking
mode: same parameters, same pretraining, and whether the model writes a reasoning trace before it writes
the answer. Neither of them is `deepseek-v4-pro`, which is the actually wider model.

This matters for a deployment because the two modes are not ranked the same way on every task. On BIRD,
measured over 600 development questions at one prompt, the thinking mode **raised the ceiling and lowered
the conversion**:

| | thinking mode | non-thinking | difference |
|---|---:|---:|---|
| best candidate exists in the pool | **69.83%** | 65.50% | **+4.33pp** |
| selector returns the correct one | **91.17%** | 98.22% | **−7.05pp** |
| score | 63.67% | 64.33% | −0.66pp (control spread 3.3pp) |

Per slot the difference was 61.94% against 63.59%, forty-two discordant cases against thirty-three,
exact McNemar p = 0.356 — **not significant**. So the honest statement is not "the thinking model is
worse". It is: *on short questions, thinking is paid for and not always collected; on questions that
need several steps, the same mode is the reason a correct candidate exists at all.* The difficulty is
the variable, and it is not delivered by the model name.

**Decide with one arm, not with the name.** The cheapest experiment in this repository is one candidate
and one call per case:

```bash
# the same arm twice, two endpoints
LLM_MODEL=deepseek-chat     BIRD_SPLIT=dev BIRD_ARMS=inline+evidence pnpm bench:bird:dev
LLM_MODEL=deepseek-reasoner BIRD_SPLIT=dev BIRD_ARMS=inline+evidence pnpm bench:bird:dev
```

Read the two artifacts with the pairing helper rather than by eye — the arm-level spread of a control on
600 questions is 3.3pp, which is larger than most effects a single dispatch can show. If the difference
is smaller than that, you have not measured a difference.

**Ask the artifact what answered.** An API name is an alias, and an alias can be re-pointed at new weights
without a version change. Every arm row now records the models that actually served it:

```ts
const { report } = await runBird({ /* … */ });
report.arms[0].servedModels; // { 'deepseek-v4.1-flash-1017': 1532 }
```

One entry means the row's numbers belong to the base its settings name. Two entries mean they belong to
neither, and the console line prints `served-by 2` so that a mixed base cannot be read as a clean score.
`cases[i].tokens.served` carries the same fact per question — a cross arm legitimately asks two endpoints.

## Schema linking

Long schemas do not fit in a prompt. `linkSchema` ranks columns with three
independent recallers and fuses them with Reciprocal Rank Fusion:

1. **name** — the question tokens overlap the column name (`order_date` matches
   "date");
2. **alias** — a curated synonym matches (`sales` → `amount`);
3. **value** — a sample value matches (`north` → `region`).

```ts
import { linkSchema } from '@agentix-e/nl2charts-ai';

const linked = linkSchema('sales in the north by territory', [
  { table: 'orders', columns: [
      { name: 'region', type: 'VARCHAR', aliases: ['territory'], samples: ['north', 'south'] },
      { name: 'amount', type: 'DECIMAL', aliases: ['sales'] },
  ]},
], 12);

// [{ table: 'orders', column: 'amount', score: …, recalledBy: ['alias', 'name'] },
//  { table: 'orders', column: 'region', score: …, recalledBy: ['alias', 'name', 'value'] }]
```

Each recaller is optional. Disabling them is how the ablation measures each
one's contribution:

```ts
linkSchema(question, schema, 3, ['name']);              // name only
linkSchema(question, schema, 3, ['name', 'alias']);     // + aliases
linkSchema(question, schema, 3, ['name', 'alias', 'value']); // + value profiling
```

Measured on 25 questions over the benchmark fixture (recall@3): name 20%,
+alias 56%, +value 84%. The value profiler is worth 28pp on its own. See
[benchmarks](../benchmarks.md).

### Letting the linker read the evidence

The hint the pipeline prints above the question (`Likely columns: …`) is built
from the question alone. If you already have a sentence of context about the
question — the dataset's hint, a glossary line, a note from whoever asked — the
linker can read that too:

```ts
const pipeline = createPipeline({
  provider,
  linkEvidence: true,
  prompt: { dialect: 'SQLite', evidence: 'The units on a line are stored in qty.' },
});
```

The switch is off by default, and the reason is comparison rather than caution:
turning it on changes the hint, so a measurement taken before it and one taken
after it are measurements of two prompts. Turn it on when you have evidence and
are measuring from a clean baseline.

What it buys, on 1,534 BIRD dev questions with no model calls: the hint covers
41.5% of the columns the answer uses when built from the question, and 55.2%
when it also reads the evidence. The evidence is not a paraphrase of the
question — read alone it covers 48.1%, more than the question does.

### Sending a whole prompt that is not ours

Every other option on this page adds a block or a rule to the prompt this package
assembles. `template` replaces the assembly:

```ts
const pipeline = createPipeline({
  provider,
  prompt: { template: 'macsql-bird', evidence: 'Units are stored in qty.' },
});
```

`'macsql-bird'` is the BIRD prompt published with MAC-SQL: a five-rule constraint
list, two worked examples, and an output shape where the model writes one
statement per sub-question and the last one is the answer. It is here because the
difference between this package's prompt and another system's has to be
measurable as one object — a sentence added to a list cannot price a skeleton. The
text is re-authored rather than copied (their repository carries no licence file),
the card keeps the column type, and the value examples are not compiled; all three
differences are listed in [benchmarks](../benchmarks.md).

Three things follow from "the template is the whole prompt":

- A block it has no slot for **throws** rather than being dropped. `definitions`,
  `demonstrations`, `values`, `rowSamples`, `plan`, `interpretation`, `decompose`,
  `reasoning`, `notes` and a non-SQLite `dialect` are each refused by name, so a
  caller cannot believe a lever is on when nothing reads it.
- The reply is read from its **last** fenced block, not its first: a template whose
  format is a sequence puts the answer last. `readStatement` decides that from the
  prompt, so a caller that continues the conversation does not have to remember.
- `samples`, `descriptions` and `foreignKeys` still apply — they describe the card,
  which the template renders in its own layout.

### Three templates, three procedures

A template is not only a layout. The one that ships opens by telling the model
*how to work* — split the question into the sub-questions it is built from, write
the statement that answers each, and let the last one be the answer — and that
sentence is the difference between 65.93% and a bare skeleton. Two more templates
carry the two other procedures a text-to-SQL system can ask for, so the choice can
be measured rather than argued about:

| template | the procedure it states | what it is for |
| --- | --- | --- |
| `macsql-bird` | decompose, then answer | the one this package ships |
| `macsql-bird-qp` | plan first: the tables, then the operations, then the output columns | a plan written *inside* the reply, which costs no extra call — not the `plan` option, which carries a plan written in an earlier call and lost 7.2pp |
| `macsql-bird-os` | decompose, with examples written for this database | needs `examples`; see below |

`macsql-bird-os` is the one template whose prompt is not fixed text: it carries
question-SQL pairs **written for the database in front of it**, and the caller has
to supply them:

```ts
import { buildExamplePrompt, parseExamples } from '@agentix-e/nl2charts-ai';

// One call per database, not per question. Cache the reply; it is keyed on the
// prompt and the model.
const reply = await provider.complete({
  messages: [{ role: 'user', content: buildExamplePrompt(schema, 3) }],
  temperature: 0,
});
const examples = parseExamples(reply.text, 3);

const pipeline = createPipeline({ provider, prompt: { template: 'macsql-bird-os', examples } });
```

Both directions are refused, because a block that is silently dropped and a
template that renders a heading over nothing are the same defect seen from either
side: `macsql-bird-os` without `examples` throws, and `examples` handed to either
of the other two throws. The generated pairs are parsed by the package rather than
by your code, and a pair whose statement is not a read, repeats an earlier one, or
was cut off mid-fence is dropped — a truncated statement in the prompt teaches a
syntax error.

### Two opt-in tail options

Two fields on `PromptOptions` act on the part of a template prompt that follows the question —
the text a provider's prefix cache cannot serve — and both are off by default:

- `closingFirst: true` renders the closing instruction immediately before the
  `【Question】` block instead of at the end, so it sits inside the shared prefix. It reorders the
  same characters (same length, same lines) and only applies to a template prompt.
- `userLeadOnly: true` sends only the fixed lead (`Use the schema above.`) in the user turn, so
  the question is not sent a second time after the cached prefix. It requires a template prompt
  and `linking: false`, because the hint lives in that user message.

```ts
const pipeline = createPipeline({
  provider,
  prompt: { template: 'macsql-bird', closingFirst: true },
  linking: false,
});
```

Absent, the request is byte-identical to the shipped one, and either option without a template
throws. Each is a measurement lever, not a shipped default: on 1,532 BIRD dev questions the tail
audit prices `closingFirst` at a ceiling of 51.31 bill-bearing tokens a case (16.19% of the bill)
and `userLeadOnly` at 35.74 (11.27%), so each needs a paired accuracy run before a default could
move. See [benchmarks](../benchmarks.md).

### What ships, as one object

A `template` plus an `evidence` plus a card setting is a *combination*, and a
combination a caller assembles by hand is a combination nobody measured. So the
one this project ships is a value in the package:

```ts
import { resolveShipment } from '@agentix-e/nl2charts-ai';

const shipped = resolveShipment({ dialect, evidence });
const pipeline = createPipeline({ provider, prompt: shipped.options, linking: shipped.linking });
```

`resolveShipment` returns three things: the `PromptOptions` to pass, the `linking`
flag the recipe pins (the hint lives in the user message, so it is not part of the
prompt object), and the name of the recipe that answered. `shipped.recipe` is
`'shipped-sql'` — the MAC-SQL skeleton on this project's card with the dataset's
evidence — when the dialect is SQLite, and `'assembled'` otherwise, with
`shipped.fellBackFrom === 'shipped-sql'` so a caller can tell a prompt change from
a dialect change.

Why that combination: on 1,532 BIRD dev questions it answered 1,010 (65.93%)
against the assembled prompt's 980 (63.97%) — paired 119:89, +1.96pp, exact
McNemar p = 0.0441 — at 64% of the list-price bill (317 bill-bearing tokens a case against 736) and the same single call. The
template is a fixed prefix a provider caches, so what is billed is the card, and
the card is smaller than the assembled prompt's. See
[benchmarks](../benchmarks.md).

Two consequences worth knowing before you override it:

- The dialect is **canonicalised**, not passed through: a runner reporting `sqlite`
  gets a prompt that says `SQLite`, because a prompt whose instruction and examples
  are SQLite in one case and the caller's spelling in another is a prompt written
  in a dialect no documentation names.
- A dialect the recipe cannot state **falls back rather than throws**. The template
  names SQLite in its instruction and both worked examples, so a PostgreSQL caller
  gets the assembled skeleton — the one that can state any dialect — and the
  fallback is reported, not silent. Ask for a specific recipe with
  `resolvePrompt(findSqlRecipe('shipped-sql'), …)` if you would rather have the
  refusal.
- The card's **width is part of the recipe**, not a number you are expected to
  remember. `resolveShipment` hands the builders the width its reading was taken at
  (400 column lines), and the payload can still override it with `schemaLines` when
  you have priced another one. This is not cosmetic: the builders' own default is 40,
  and at 40 column lines the BIRD dev corpus — 75 tables, 798 columns — loses 22 of
  its tables and 415 of its 798 columns, so **587 of its 1,532 questions would be asked
  about a schema missing a table their answer reads**. A schema wider than about 400
  columns is the case to raise it for; `bench:bird:reach` measures what any width
  hides.

### What it costs to change what ships

A recipe that ships is a decision, and the decision has a price. This project pays it per question,
forever, so the rule that promotes a recipe is not "the arm with the highest accuracy" — that rule
adopts 66.45% at nine times the tokens for a gain the design cannot resolve. The promotion rule is a
gate, and the gate is code:

```
$ pnpm bench:bird:ship
44991167518  macsql-prompt         +1.96pp  p=0.0441  cost=0.43x  needs=1.00pp  ship
recipe: shipped-sql (moved)
```

Three numbers decide it, and they are in `DEFAULT_SHIPMENT_POLICY` rather than in a discussion:
`alpha` 0.05, a floor of **1.0pp** (about what 1,532 paired questions resolve at 80% power), and a
tariff of **5 points per 1× extra cost** — so a prompt at twice the price must be five points better
and one at nine times the price must be forty. A candidate also has to survive its own arithmetic:
the paired counts must add up to the difference between the arms, and the interval must contain the
effect the counts state.

If you are extending the prompt, the useful consequence is the cheapest one: **a prompt that is both
better and smaller ships without an argument**, which is what `macsql-prompt` is (0.43× the
bill-bearing tokens and 0.64× the list-price bill of the assembled skeleton). A prompt that buys a point by doubling the bill needs
five. And a prompt that is better by less than a point is not rejected for being small — it is
rejected because at this sample size it has not been measured, which is a different sentence and the
one the gate prints.

## The pipeline, including repair

```ts
import { createPipeline } from '@agentix-e/nl2charts-ai';

const pipeline = createPipeline({ provider, maxRepairs: 2 });

const { sql, attempts, linked } = await pipeline.ask({
  question: 'revenue by region',
  schema,
});
```

The loop is:

1. link the schema and build a prompt that states the rules (SELECT only, one
   statement, no comments);
2. ask for a candidate;
3. extract SQL from the answer (fenced block or plain text);
4. run the guard;
5. if rejected, send the rejection reason back and ask again — up to
   `maxRepairs` times;
6. if the budget is exhausted, throw `NL2C_E_GUARD_REJECTED` with the attempt
   count and the last reason.

A model that "fixes" a query by dropping a table cannot succeed, because the
guard runs on every attempt.

## When the statement runs and returns nothing

A statement the engine accepts can still be wrong, and the cheapest evidence of that is
an empty result: if the question asks for something and the query returns no rows, the
filter matched nothing, a join eliminated every row, or the condition is stricter than
the question. The pipeline can spend one turn on exactly that.

```ts
const pipeline = createPipeline({
  provider,
  // One turn, only when the statement returns no rows. Budgeted apart from `maxRepairs`:
  // a statement the engine refused and a statement the question refused are different
  // failures, and one counter would make the cost of each unreadable.
  emptyRetry: 'diagnosed',
  // Return the row count and the turn becomes possible. Return nothing and the pipeline
  // does not look: "I do not measure rows" is not "there were none".
  execute: async (sql) => ({ rows: await countRows(sql) }),
});

const { sql, emptyRetry } = await pipeline.ask({ question, schema });
// emptyRetry: { fired: true, recovered: false } — reach and yield, so the call can be priced
```

What the second turn says is the lever, so it is a choice rather than a constant:

| mode | what the model sees | why |
| --- | --- | --- |
| `diagnosed` | the statement it wrote, that it returned no rows, and the three causes | the model cannot infer emptiness from the schema |
| `blind` | "write the statement again" | the control: same call, no information |

Use `diagnosed`. `blind` exists because a second sample at a non-zero temperature also
moves the number, and without the control a gain cannot be attributed to the diagnosis.
The pair has now been run on the dev split (1,532 questions) and the gap is not subtle:
the extra turn returned rows on **32 of 64** cases when it said what had happened, and on
**2 of 60** when it said nothing — Fisher p ≈ 9.8e-10, at a cost difference of 0.0033 calls
per case. "Write it again" is worth almost nothing; "here is what it returned" is worth
half.
On BIRD the signal is exact rather than heuristic — no question in either split has an
empty gold result, so a zero-row answer there is wrong by construction — which is why this
turn is allowed while the row-and-column *shape* guard was rejected: that one guessed.

## Writing the answer as steps

A single draft is one decision: the model picks the grain, the joins and the filters all at
once, and a mistake in the first of them is invisible in the result. `decompose` asks for the
pieces first, in the same reply:

```ts
const pipeline = createPipeline({ provider, decompose: true });
const { sql, decomposedSteps } = await pipeline.ask({ question, schema });
// decomposedSteps: 3 — how many sub-statements the model wrote before the answer
```

The model writes `STEP 1: …`, `STEP 2: …` as working statements and then the answer in a
single fenced block; the pipeline reads the **last** block, because a reply that fences each
step would otherwise hand step one to the executor — a statement that runs and answers a
different question. `decomposedSteps` is reported so an instruction the model ignored is
visible rather than assumed to have worked.

This is not the same as `plan`, which is written in an earlier call and carried into the
prompt: on the benchmark that shape measured **−7.2pp**, because the plan anchored the
statement it was meant to prepare. `decompose` keeps the reasoning inside the generation and
costs no extra call. Its own measurement is registered in
[benchmarks](../benchmarks.md#the-candidate-the-three-prompts-cannot-write) and is still
running; until it reports, the option stays off by default.

## Deterministic tests with replay

Recorded exchanges are a first-class provider, not a mock:

```ts
import { createReplayProvider } from '@agentix-e/nl2charts-ai';

const provider = createReplayProvider([
  { match: 'revenue by region', response: '```sql\nselect region, sum(amount) from orders group by 1\n```' },
]);
```

To capture new fixtures, wrap a live provider:

```ts
import { recordProvider } from '@agentix-e/nl2charts-ai';

const calls = [];
const recording = recordProvider(liveProvider, calls);
```

CI runs the replay provider, so tests are deterministic and cost nothing. Live
numbers are produced only by the benchmark workflow with a real key.

## Schema cards: comments yes, samples carefully

A schema card is not only names and types. One line of business meaning per
column (`amount DECIMAL -- total amount charged for the order`) measurably
prevents wrong joins. Enum sample values are different: they can make a model
invent a filter the question never asked for. Measured: with samples but without
an explicit rule, accuracy dropped 14.8pp because the model added
`status = 'completed'` to 31 questions. The prompt now states that sample values
are examples and only stated filters may be used; samples are off by default.

## Prompt size and cost

- `renderSchemaCard(schema)` prints one line per table; pass a limit to cap it.
- `buildSqlPrompt` includes only the rules and the card. Column hints go in the
  user message, so they can be regenerated without touching the system prompt.
- `temperature` defaults to `0`: the pipeline is not a creative task.

## Serving the pipeline as an MCP tool

A client that speaks MCP can now ask a question instead of writing SQL. The server
gains one tool when — and only when — the deployment has an endpoint to call:

```ts
import { createMcpServer } from '@agentix-e/nl2charts-mcp';
import { createHttpProvider } from '@agentix-e/nl2charts-ai';

const server = createMcpServer({
  runner,                                   // the same guarded runner as run_sql
  ask: { provider: createHttpProvider({ baseUrl: '/api/llm', model: 'your-model' }) },
});
```

`tools/list` then carries `ask_question` beside `run_sql`, and a deployment with no
key carries `run_sql` alone. The list and the dispatcher read the same option, so a
tool is never advertised that every call would fail.

```json
{
  "name": "ask_question",
  "arguments": {
    "question": "which region had the most refunded orders last quarter",
    "schema": [{ "table": "orders", "columns": [
      { "name": "region", "type": "VARCHAR" },
      { "name": "status", "type": "VARCHAR", "samples": ["completed", "refunded"] },
      { "name": "order_date", "type": "DATE" }
    ] }],
    "evidence": "A refunded order is one whose status is refunded.",
    "preview": 50
  }
}
```

Three things the tool does that a wrapper around `buildSqlPrompt` would not:

- **It executes before it answers.** The statement is run, and a statement the engine
  refuses comes back with the engine's diagnosis rather than a returned string.
  `attempts`, `failures` and `diagnoses` travel with the rows so a caller can tell a
  first-try statement from a refusal. The shipped recipe budgets **0 repair turns**
  (`SqlRecipe.repairs`; the repair turn read +0.39pp on the 23 prompts it changed,
  p = 0.0703, and was not adopted); set `AskOptions.maxRepairs` on the server, or pass
  `--max-repairs 3` to the CLI host, to allow turns explicitly.
- **The schema is the caller's.** Reading a live catalog needs a driver, and the server
  does not depend on one; a call with no tables is refused instead of guessed, and a
  table with no columns is refused because an empty card invites invented columns.
- **The row cap is the runner's.** `preview` is a request; `maxRows` is the permission.
  A caller that asks for 5,000 rows from a server configured for 1,000 gets 1,000, and
  the statement itself is not rewritten to say so.

The cost of a call is the same as the pipeline's: one generation, plus one repair per
refusal (none by default — the recipe ships `repairs: 0`), plus one execution to verify.
Set `maxRepairs` on the server options or `--max-repairs <n>` on the CLI host to override
the recipe's budget and allow repair turns.

## A literal the column spells differently is corrected before the statement runs

SQL compares text case-sensitively, so `where status = 'banned'` against a column that
stores `Banned` returns nothing — and nothing in a schema card says which case a column
uses, so no prompt can prevent it. The tool asks the column instead:

```json
// the model wrote:  select id from orders where status = 'banned'
// the tool ran:     select id from orders where status = 'Banned'
{
  "sql": "select id from orders where status = 'Banned'",
  "rows": [{ "id": 7 }],
  "grounding": { "substitutions": 1, "refused": 0 }
}
```

Three properties make this safe to leave on by default:

- **Only the data can authorise it.** Exactly one stored value equal to the literal
  ignoring case is a substitution. Two — `Banned` and `BANNED` in the same column — is a
  judgement about which rows the question meant, and the rule refuses rather than picks.
  So does a column that cannot be read, and so does one the server capped: a partial set
  of values cannot settle a literal, because finding one match in the first thousand
  rows is how a substitution becomes a guess.
- **It costs queries, not tokens.** One `select distinct` per compared column, cached for
  the length of the question. Columns with more than 1,000 distinct values — free text,
  identifiers — are treated as no answer rather than as a domain.
- **It reports itself.** `grounding.substitutions` counts the literals it rewrote and
  `grounding.refused` the sites it could not settle. A rule that fires on nothing because
  every read failed looks exactly like a database where every spelling was already right,
  and that is the difference the two numbers keep apart.

Set `ask: { readDomains: false }` to turn it off. That is the control, not a fallback:
with the rule on, every reading of your own corpus is a reading of the rule plus the
prompt, and a deployment measuring its accuracy needs both.

Next: [semantic layer](06-semantic-layer.md).
