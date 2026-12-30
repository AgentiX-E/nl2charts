# Semantic layer v5: a session over the semantic layer

Round 455. Everything nl2charts answers today is one-shot: `pipeline.ask({ question, schema })`,
the `ask_question` tool, `query_metric`, and `createGraphAsk(...).ask(question)` each take one
question and return one answer. A person using the product does not ask once. They ask, then ask
again about the same rows: "and by region?", "only last quarter", "same thing as a share", "no, I
meant paid orders". This document designs the acceptance of a second question in the same session
without changing what a first question costs or means.

## 0. What is missing, and what must not change

| Surface | Signature today | Session state |
| --- | --- | --- |
| `packages/ai/src/pipeline.ts` | `ask(request: AskRequest)` where `AskRequest = { question, schema }` | none |
| `packages/mcp/src/ask.ts` | `ask_question { question, schema?, dialect?, evidence?, preview? }` | none |
| `packages/mcp/src/semantic.ts` | `query_metric { model, query }`, `explain_metric { model, query }` | none |
| `packages/ai/src/graph-ask.ts` | `ask(question, request?: GraphAskRequest)` | none |

Four invariants must survive the change, because each is already enforced by a test or a
measurement:

1. **A single-turn request is byte-identical.** A caller that passes no session gets the same
   prompt, the same prompt tokens and the same SQL as today. Every existing reading remains
   reproducible from the code.
2. **A refusal is an answer.** An unresolved follow-up is refused with a named detail code, never
   answered against a guess.
3. **The semantic compiler stays the only authority on numbers.** A follow-up edit produces a
   `MetricQuery`, and `compileQuery` validates it; the conversation layer never writes SQL text by
   hand.
4. **The LLM is called at most once for a rewrite, and its output is validated as input.** It can
   propose a standalone question or an edit; it cannot bypass the risk checks.

## 1. Why history concatenation is not the design

The obvious implementation — append the last turns to the prompt and let the model sort it out —
fails three ways that have been measured in this repository or in the literature:

- **Cost.** The uncached tail is the part of a prompt that is billed; a transcript grows every
  turn, so the longest conversations cost the most and answer the least reliably. Round 406-415
  spent two rounds pricing how much of the bill the tail is. A transcript is the wrong tail.
- **Error propagation.** EditSQL, MIGA and Track-SQL all record that a wrong earlier SQL/context
  propagates into later turns unless the context is filtered or verified. A transcript carries
  every wrong guess forward verbatim.
- **Ambiguity drift.** nl2charts' contract is that an ambiguous metric or join path is refused
  with candidates. A transcript invites the model to pick one silently; a typed state does not.

What replaces it: **a session is a fold over resolved turns** — the questions, the query each one
resolved to, and the observed result shape — not a transcript. History is a value derived from
turns; the model sees a bounded card at most.

## 2. The contract

### 2.1 A turn

```ts
// packages/core/src/conversation/types.ts — pure, no IO, exported from core as a subpath
export type TurnLanguage = 'sql' | 'semantic' | 'sparql' | 'cypher';

export type ResolvedRequest =
  | { readonly language: 'sql'; readonly sql: string }
  | { readonly language: 'semantic'; readonly query: MetricQuery; readonly modelDigest: string }
  | { readonly language: 'sparql' | 'cypher'; readonly statement: string };

export type TurnOutcome =
  | { readonly status: 'ok'; readonly columns: readonly string[]; readonly rows: number }
  | { readonly status: 'refused'; readonly code: string };

export interface ConversationTurn {
  readonly index: number;            // 0-based within the session
  readonly question: string;         // what the user typed
  readonly standalone: string;       // the self-contained question that was answered
  readonly request: ResolvedRequest; // what the turn resolved to
  readonly outcome: TurnOutcome;     // shape held; rows are never stored
  readonly schemaDigest: string;     // scope binding, see 2.5
}
```

Design choices:

- **No row data, no rendered text.** The turn holds column names and a row count. Rows stay in the
  host; storing them would duplicate a database into a session file and make erasure a second
  contract.
- **`standalone` is what is replayed.** A later turn never re-reads the earlier transcript; if
  the earlier turn is in context it is via its self-contained form.
- **`index` is the identity.** Turn ids are `(sessionId, index)`; no wall clock is read inside
  this package (a host may record its own timestamps in its store adapter).

### 2.2 The store port

```ts
export interface ConversationStore {
  load(sessionId: string): Promise<readonly ConversationTurn[]>;
  append(sessionId: string, turn: ConversationTurn): Promise<void>;
  clear(sessionId: string): Promise<void>;
}

export interface MemoryConversationStore extends ConversationStore {
  readonly size: number;
}

export function createMemoryConversationStore(options?: {
  readonly maxTurns?: number; // default 20; oldest turns beyond the bound are dropped
}): MemoryConversationStore;
```

The port lives in `core` (contract only). The in-memory implementation is the product default and
is pure. A host that wants durable or cross-session memory injects its own implementation — the
cortex adapter in `host-memory-contracts.md` is one — and the product imports nothing.

### 2.3 The dialogue state is a fold

```ts
export interface DialogueFocus {
  readonly language?: TurnLanguage;
  readonly standalone?: string;
  readonly statement?: string;                 // last SQL/SPARQL/Cypher statement
  readonly query?: MetricQuery;                // last semantic query
  readonly columns?: readonly string[];
  readonly rows?: number;
  readonly refusedCode?: string;
}

export function focusOf(turns: readonly ConversationTurn[]): DialogueFocus | undefined;
export function dialogueStateOf(
  turns: readonly ConversationTurn[],
  limits?: { readonly maxTurns?: number },
): { readonly turns: readonly ConversationTurn[]; readonly focus?: DialogueFocus };
```

`focusOf` is pure and total. The state is never written down separately: a store holds turns, and
state is recomputed from them. That is the same property the repository already relies on for the
coverage ledger and the freshness ledger — a derived value cannot drift from its journal.

### 2.4 Two resolution paths, one output

```ts
export type MetricQueryEdit =
  | { readonly kind: 'setMetric'; readonly metric: string }
  | { readonly kind: 'addMetric'; readonly metric: string }
  | { readonly kind: 'removeMetric'; readonly metric: string }
  | { readonly kind: 'groupBy'; readonly dimensions: readonly string[] }
  | { readonly kind: 'addDimension'; readonly dimension: string }
  | { readonly kind: 'removeDimension'; readonly dimension: string }
  | { readonly kind: 'filter'; readonly predicate: Predicate; readonly replace?: boolean }
  | { readonly kind: 'removeFilter'; readonly column: string }
  | { readonly kind: 'timeGrain'; readonly dimension: string; readonly grain: TimeGrain }
  | { readonly kind: 'orderBy'; readonly field: string; readonly direction?: 'asc' | 'desc' }
  | { readonly kind: 'limit'; readonly limit: number };

export function applyEdit(
  query: MetricQuery,
  edit: MetricQueryEdit,
  model: SemanticModel,
): MetricQuery;
```

`applyEdit` is a pure function over semantic-layer values. Every outcome is then compiled by
`compileQuery`; an edit that references an unknown metric, dimension or column fails with the
compiler's own code (`UNKNOWN_METRIC`, `UNKNOWN_DIMENSION`, `UNKNOWN_COLUMN`) and is never
silently dropped.

**Path 1 — deterministic edit (zero model calls).** A closed, testable set of follow-up patterns
over the last semantic query:

| Pattern (English / Chinese) | Edit |
| --- | --- |
| "what about / and for <value>" | `filter` replacing the predicate on that column |
| "only <value>", "excluding <value>" | `filter` with `=` / `!=` |
| "by <dimension>", "break down by", "按<维度>拆分" | `addDimension` |
| "drop / without <dimension>", "totals only" | `removeDimension` / `groupBy []` |
| "last month / this quarter / in <year>" | time predicate on the time dimension, or `timeGrain` |
| "per month / by week" | `timeGrain` on the selected time dimension |
| "top N / bottom N" | `orderBy` + `limit` |
| "as a share / per-row" | replaces the metric with its `share` form where the model declares one |
| "clear / start over" | no edit; the turn is standalone |

The classifier is a pure function of `(utterance, focus, model)`. When it cannot classify
deterministically it returns `undefined` and the turn falls through to Path 2. One subtlety that is
deliberately not deterministic: when an utterance matches two dimensions (two date columns), the
classifier returns **ambiguous** and the turn is refused with `AMBIGUOUS_FOLLOWUP` listing the
candidates, rather than picking the first.

**Path 2 — bounded rewrite (one optional model call).** A `FollowUpResolver` port:

```ts
export interface FollowUpInput {
  readonly question: string;
  readonly focus?: DialogueFocus;
  readonly schema?: readonly SchemaTable[];
  readonly model?: SemanticModel;
  readonly dialogue?: string;   // the bounded card, or absent when empty
}
export interface FollowUpResolution {
  readonly standalone: string;
  readonly edit?: MetricQueryEdit;
}
export interface FollowUpResolver {
  resolve(input: FollowUpInput): Promise<FollowUpResolution | undefined>;
}
```

Two implementations:

- `createHeuristicFollowUpResolver()` — deterministic, resolves only repeated-question phrases
  (`same`, `repeat`, `again`, 同样, 一样, 同上, 重复) to the focus's `standalone`; otherwise returns
  `undefined` so the caller treats an independent utterance as standalone, which is the honest
  behaviour.
- `createLlmFollowUpResolver({ provider, model, maxTokens, temperature })` — one call with
  `purpose: 'resolve'`. The prompt contains the rendered dialogue card (or the focus's last resolved
  question when the card is empty), the vocabulary and tables, **not** the transcript; the reply is
  parsed as JSON and validated: `standalone` when present must be a non-empty string and `edit` must
  parse as a `MetricQueryEdit`. When a known model and focus query are available the edit is applied
  with `applyEdit`: an edit that cannot be applied is dropped when a standalone remains, and with no
  standalone left the reply is refused as `NL2C_E_LLM_INVALID_RESPONSE`. Any malformed reply is
  `NL2C_E_LLM_INVALID_RESPONSE` and the turn is refused, not retried silently.

**Implementation state (round 459).** `applyEdit`/`applyEdits`, `classifyFollowUp`,
`renderDialogueCard` and `describeMetricQuery` live in the pure core subpath
`@agentix-e/nl2charts-core/conversation`. The deterministic set covers start over/clear, totals
only, dimension drops, time grains, share, top/bottom N, dimension phrases and value filters; the
"last month / this quarter / in <year>" time-predicate row above is **not** part of the round 459
closed set and falls through to Path 2. `createConversation` composes the single-turn pipeline over
the memory store: explicit `query` and deterministic edits compile with zero model calls, resolver
rewrites carry the bounded card, schema scope is digest-bound, and ambiguous, unresolved and
inapplicable turns are refused by name. `PromptOptions.dialogue` renders `Resolved dialogue:` only
for a non-empty card (single-turn prompts stay byte-identical); `TEMPLATE_CONFLICTS` refuses
`dialogue` on templates without the slot; `GraphAskRequest.dialogue` carries the same block into
the graph prompt. The zero-call benchmark `pnpm bench:semantic-conversation` covers 19 rule turns
in 9 scripts and 2 adversarial refusals (verdict ok).

When `edit` is returned, the server compiles and executes it against the same `SemanticModel`
that produced the focus (digest checked, 2.5). When only `standalone` is returned, the ordinary
single-turn path runs with the card in its context.

### 2.5 Scope binding

A session is bound to the schema (and, for a semantic turn, to the model digest):

```ts
export function schemaDigest(schema: readonly SchemaTable[]): string; // already computed by the microglia fixture
export function semanticModelDigest(model: SemanticModel): string;   // canonical JSON, SHA-256
```

Loading a session whose last turn's `schemaDigest` differs from the current schema refuses with
the detail code `SESSION_SCOPE_CHANGED` (inside `NL2C_E_INVALID_INPUT`; the closed top-level error
set is unchanged, as every other semantic detail code is). Continuing a session across a schema
change would silently attach a query built on other tables; refusing by name is the only reading
that cannot lie.

## 3. The card that may enter the prompt

```ts
export function renderDialogueCard(
  state: { readonly turns: readonly ConversationTurn[]; readonly focus?: DialogueFocus },
  options?: { readonly maxTurns?: number; readonly maxChars?: number; readonly includeStatement?: boolean },
): string;
```

Rules, in the order they matter:

1. **Bounded.** Defaults: last 4 turns, 1,200 characters (`maxChars`). The card is truncated on a
   turn boundary, never mid-sentence, and the truncation states how many earlier turns were
   omitted.
2. **Resolved values only.** Each turn contributes its `standalone`, its resolved statement or
   metric query summary (one line), and its column/row shape. Raw questions with pronouns and raw
   rows are never rendered.
3. **Stable bytes.** Given the same turns and options the card is byte-identical; a card built
   from zero turns is `''`, and an empty card adds no heading (the same rule `PromptOptions.knowledge`
   already follows).
4. **Optional statement.** `includeStatement` defaults to true for the last SQL turn because a
   follow-up SQL edit needs the previous statement's shape, and false for graph statements, which
   are large; the graph path carries the standalone question and the shape instead.

The card slots into the existing prompt builder as a new optional block `PromptOptions.dialogue`,
rendered after the schema/data hints and above the question — the same place `knowledge` sits, with
its own heading so a reading can tell the two apart. `buildAskMessages` treats an empty string as
byte-absent.

## 4. Surfaces

### 4.1 Library

```ts
// packages/ai/src/conversation.ts
export function createConversation(options: {
  readonly pipeline: AskPipeline;              // created by createPipeline
  readonly store?: ConversationStore;          // default: in-memory, maxTurns 20
  readonly resolver?: FollowUpResolver;        // default: heuristic only (no model call)
  readonly depth?: number;                     // card turns, default 4
  readonly maxChars?: number;                  // card budget, default 1200
}): {
  ask(request: { sessionId: string; question: string; schema: readonly SchemaTable[] }): Promise<AskResult & {
    readonly standaloneQuestion: string;
    readonly turn: ConversationTurn;
    readonly resolvedBy: 'edit' | 'rewrite' | 'standalone';
  }>;
  history(sessionId: string): Promise<readonly ConversationTurn[]>;
  clear(sessionId: string): Promise<void>;
};
```

`createConversation` composes `pipeline.ask`; it does not fork it. A rewrite that produces a
standalone question calls `pipeline.ask` with `dialogue: card` so the model sees the card; a
deterministic edit never calls the model at all.

`createGraphAsk` receives the same shape: `ask(question, request)` gains an optional
`dialogue?: string` on its request (rendered card), so a graph follow-up has the same bounded
context seam without a new state machine in the graph package.

### 4.2 MCP

`ask_question` gains an optional `sessionId` (string, min length 1). `ask_sparql` / `ask_cypher`
gain the same. `query_metric` gains `sessionId` together with the optional `target` from the
multi-target design. A server that wants sessions supplies `conversation: { store, resolver,
depth, maxChars }` in its options; without it a `sessionId` argument is refused with
`SESSION_NOT_CONFIGURED` (a detail code) rather than silently ignored. Responses add `turnIndex`,
`standaloneQuestion` and `resolvedBy`; the existing fields are unchanged.

### 4.3 CLI

`nl2charts ask` gains `--session <id>`: turns are appended to a JSONL journal under the CLI's
cache directory (`sessions/<id>.jsonl`), one object per turn with the same shape the store
returns. `--session` with no value lists the session ids; `--clear-session <id>` removes one. The
journal is read-only for the product: it is the host's file, the same `ConversationStore` contract,
implemented in `node`/`cli` where the filesystem already lives.

**Implementation state (round 461).** Both surfaces are implemented and tested
(`packages/mcp/test/session.test.ts`, `packages/cli/test/ask-command.test.ts`).

- **MCP** (`packages/mcp/src/session.ts`): `McpServerOptions.conversation` (one `{store, resolver?,
  depth?, maxChars?}` for every session-aware tool, with per-tool options still accepted) enables
  an optional `sessionId` on `ask_question`, `ask_sparql`, `ask_cypher` and `query_metric`. Without
  a store, a `sessionId` is refused as `NL2C_E_INVALID_INPUT` with `data.code =
  SESSION_NOT_CONFIGURED`; a blank or non-string one is a `-32602` argument error. Session calls add
  `turnIndex`, `standaloneQuestion` and `resolvedBy`; without `sessionId` the response is unchanged.
  `query_metric` appends a semantic turn whose scope digest is the model tables' structural
  digest. The graph tools mirror the conversation fold: scope check, bounded card via the shared
  `renderDialogueCard`, heuristic resolver by default (or the configured resolver), `EDIT_NOT_APPLICABLE`
  when a resolver proposes an edit, `UNRESOLVED_FOLLOWUP` for a dependent utterance, and the
  resolved turn appended (including refused answers, with their `errorCode`).
- **The prompt rule a rewrite exposed.** The shipped SQL template (`macsql-bird`) is a whole prompt
  and `TEMPLATE_CONFLICTS` refuses `dialogue` on it. A stateless question keeps the shipped prompt
  byte-identical; a rewrite turn that must carry the card answers through the assembled recipe
  (which has the slot) and the payload names `promptRecipe: "assembled"`.
- **CLI** (`packages/cli/src/journal.ts`, `main.ts`): `nl2charts ask --db ... --question ... --llm
  ... --model ... [--session <id>]` prints the JSON payload; `--session <id>` appends to
  `sessions/<id>.jsonl` under `NL2CHARTS_CACHE_DIR` / `XDG_CACHE_HOME` / `~/.cache`; `--session`
  (or `--session=`) lists ids; `--clear-session <id>` removes a journal. Tool refusals exit 1 with
  the detail code in brackets on stderr; command-line errors exit 2.
- **`DialogueContextPort`** (`packages/ai/src/conversation.ts`): `createConversation` accepts a port
  whose `render({state, depth, maxChars})` returns the card; the default is the bounded card; a
  throwing port or a non-string result is treated as empty.

## 5. Refusals (detail codes, inside the existing closed set)

| Detail code | Raised when |
| --- | --- |
| `SESSION_NOT_CONFIGURED` | a `sessionId` arrived at a server with no conversation store |
| `SESSION_SCOPE_CHANGED` | the last turn's schema digest differs from the current schema |
| `AMBIGUOUS_FOLLOWUP` | two or more focus items match and the deterministic classifier will not choose |
| `EDIT_NOT_APPLICABLE` | an edit was named for a turn whose language or shape cannot take it |
| `UNRESOLVED_FOLLOWUP` | the resolver returned no standalone and no edit for a question that is not standalone |

Every one is a return value, not a thrown exception, when it crosses a tool boundary — the same
rule `ask_question` already follows.

## 6. Validation plan

### 6.1 Deterministic (¥0, CI)

- `test/semantic-conversation.test.ts`: `applyEdit` table (every edit kind, every refusal),
  classifier table (English and Chinese patterns, ambiguity), the fold (order, bound, refusal
  turns do not erase focus unless the turn replaced it), card rendering (byte-stable, empty,
  bound, truncation states the count), store (bounded, clear, isolation by id).
- Property: `dialogueStateOf(store.load(id))` is invariant under adding/removing the store
  round-trip; prompts for a session of length 1 with `dialogue: ''` are byte-identical to today.
- Scope: `schemaDigest` changes with each column/type/comment; `semanticModelDigest` is
  independent of object key order and of array order only where the model's semantics allow it
  (tables, dimensions and metrics are ordered in the model, so their order is part of the digest).

### 6.2 Zero-call benchmark

`eval/semantic-conversation.ts` (script `bench:semantic-conversation`, no model calls): a set of
conversation scripts over the existing 49-question semantic fixture — a base question followed by
2-4 follow-ups each with a gold `MetricQuery` and gold rows. Metrics per turn: exact metric-query
match and executed-row match (executed on the DuckDB fixture already used by
`eval/semantic-bench.ts`). The deterministic arm must reach 100% on the scripts that exercise
rule-classifiable edits, and 0 false answers on the adversarial scripts (where the right answer is
a named refusal). Any script the rules cannot classify is a refusal with `UNRESOLVED_FOLLOWUP`,
and is reported, not counted as correct.

### 6.3 External benchmark (pre-registered; paid only after approval)

SParC (dev: 422 dialogues / 1,203 questions) and CoSQL (dev: 293 dialogues / 1,007 questions in the
frozen file; the public card quotes 292 / 1,008, and the digest in `eval/baseline/multi-turn-dev.json`
fixes exactly what was measured) are
the standard multi-turn text-to-SQL benchmarks: gradient of interaction execution accuracy (IEX)
and question-level execution accuracy (QEX). Reference points (different training regimes, quoted
only as orientation): Track-SQL reports QM-EX 57.81 / IM-EX 50.71 on SParC and 28.67 / 45.05 on
CoSQL; Rose-SQL reports a training-free Qwen3-8B arm near 45 IEX-equivalents; the SOTA2 aggregate
page lists 74.1 / 77.6 average EX for fine-tuned/RL 4B arms. Our arms are prompt-only and not
comparable to fine-tuned numbers on the same bar; the experiment that matters here is paired:

| Arm | Protocol |
| --- | --- |
| A (stateless) | every turn as a standalone question, no card |
| B (card) | the same pipeline with the rendered dialogue card |
| C (edit, semantic only) | only on the semantic scripts; no external benchmark |

Pre-registration would fix: the slice (first N dialogues of dev under a seeded order), the metric
(QEX per turn, then IEX per dialogue), the bar (B − A ≥ +5 points on QEX with exact McNemar
p < 0.05, or the arm closes), the cost ceiling (a token count from the frozen schema cost model,
CNY ≤ 10), and the model (`deepseek-chat`, temperature 0). Nothing is dispatched until the
deterministic benchmark and the zero-call ceiling of the card (how many turns in the frozen
stateless run were refused or wrong in a way the previous turn could have resolved) clear the bar.

**Round 464 froze the protocol** (`eval/prearms/multi-turn.json`,
`docs/design/multi-turn-preregistration.md`, `eval/multi-turn-ceiling.ts`). The zero-call ceiling,
from the closed anaphora/ellipsis marker test over the frozen dev files, is SParC 538/1,203
(44.72%), CoSQL 290/1,007 (28.80%), pooled 828/2,210 (37.47%) — above the +5pp bar, so the axis is
not closed in writing. The seeded slice (`sha256("465:<dataset>:<index>")`, whole dialogues until
30 turns per dataset) is 17 dialogues / 63 turns / 23 context-dependent (36.51%). Cost, from the
measured round-451 `deepseek-chat` token basis: ¥0.0015 per turn per arm plus ¥0.0006 card
overhead; the slice projects ¥0.2246 (cap ¥1.00), full dev projects ¥7.88 and ¥11.82 at 1.5×
safety against the ¥10 arm cap, so the full stages are conditional on
`spent + 1.5 × projected ≤ ¥10`. Nothing was dispatched in round 464. Round 465 built the
harness (`eval/multi-turn-arm.ts`, `eval/multi-turn-fetch.mjs`, workflow `multi-turn-arm.yml`)
and its tests. The slice was then dispatched (`52735371433`, 63 turns): arm A 25/63 = 39.68% vs
arm B 35/63 = 55.56% (+15.87pp, p = 0.00635), clearing the bar; full dev followed under the cap:
SParC 1,199 judged A 42.95% → B 66.14% (+23.19pp, p = 2.23e−62), CoSQL 980 judged A 58.78% →
B 68.67% (+9.90pp, p = 3.52e−21), pooled 50.07% → 67.28% (+17.21pp, p = 2.91e−82), spend
¥2.6954 of ¥10. The bounded card is the session default; no further prompt-only arm is planned.

## 7. Phasing

Rounds follow the unified schedule in `sota-roadmap.md` (round 456), which renumbered this table
from round 455's lane-local numbering; the edit algebra runs in parallel with the SPARQL target.

| Round | Scope | Model calls | Cost | Gate |
| --- | --- | --- | --- | --- |
| 457 | core: turn types, store port + memory store, fold, digests, refusal codes; tests + eval ledger | 0 | ¥0 | 4-dim coverage ≥ 95% on new modules; single-turn prompts byte-identical |
| 459 (done) | semantic edit algebra + classifier + card renderer; `PromptOptions.dialogue`; `createConversation`; `createLlmFollowUpResolver` behind the port | 0 | ¥0 | deterministic benchmark 100% on rule scripts; every non-classifiable utterance refused by name — 19/19 exact, 2/2 refusals |
| 461 (done) | MCP `sessionId` + `conversation` option across `ask_question`/`ask_sparql`/`ask_cypher`/`query_metric`; CLI `--session` journal | 0 | ¥0 | tool contract tests; `check-exports`, `check-commands`, docs guide 79 |
| 464 (done) | SParC/CoSQL protocol + pre-registration document (no dispatch) | 0 | ¥0 | frozen digest + counts; pooled ceiling 37.47% clears +5pp bar; slice 63 turns / 23 dependent (36.51%); staged caps ¥1 / ¥10; nothing dispatched |
| 465 (done) | the pre-registered paired dispatch (A vs B) | three dispatches | ¥2.6954 | slice +15.87pp (p=0.00635); SParC full +23.19pp, CoSQL full +9.90pp, pooled +17.21pp (p=2.91e−82); verdict `supported` |

## 8. Rejected alternatives

- **Concatenate the transcript into the prompt.** Rejected in §1: unbounded cost, error
  propagation, ambiguity drift.
- **Let the model rewrite with the full schema and full previous SQL every turn.** The card is
  bounded and carries the resolved query; full SQL for a three-table query is already hundreds of
  tokens and repeats the schema the prompt already has.
- **A server-side session object keyed by connection.** MCP tools are stateless per call and a
  connection can host several conversations; an explicit `sessionId` is testable and survives
  reconnects.
- **Storing rows in the turn.** Rows are data under the host's governance; the turn stores shape
  only.
- **Making the edit algebra cover free-form natural language.** It covers a closed pattern set;
  everything else is a rewrite (one call) or a named refusal. Growing the classifier by trial is
  the failure mode the rest of this repository calls "guessing".

## 9. Open questions

1. Should a failed edit (`EDIT_NOT_APPLICABLE`) fall back to a rewrite or refuse? The design
   refuses; a fallback would hide a mismatch between the classifier and the focus.
2. Should `query_metric` accept a semantic edit without a session (stateless "previous query"
   argument)? That is an API for the host to pass the previous `MetricQuery` explicitly; it is
   smaller than a session and could be added if a host asks for it.
3. Should the card include the previous *result shape* for SQL (column list with types)? Column
   names are included; types are omitted until a reading shows they matter.
