# Optional host memory: generic ports, with cortex and microglia as host-side adapters

Round 455. Two sibling repositories were read for this design: `AgentiX-E/cortex` (with
`cortex-docs`) and `AgentiX-E/microglia` (with the existing connector fixture in this repository).
The question is whether either can enhance nl2charts — including the semantic layer — when it is
*wired optionally on the host side against a generic contract*, without the product depending on
either library. This document records what each library actually is, which contracts nl2charts
must expose for that to be possible, what each one can and cannot contribute, and what evidence
exists.

## 1. What the two repositories are (as read)

### 1.1 cortex

- A cognitive memory layer for agents for Node.js and the browser. Packages: `cortex-core`
  (contracts and pure algorithms, zero I/O), `cortex-memory` (the runnable `CortexMemory`, which
  `implements SessionAwareMemorySystem`), `cortex-storage` (optional backends behind subpaths;
  root exports nothing), `cortex-ai`, `cortex-io`, `cortex-eval`, `cortex-playground`.
- Its measured path is long-session question answering: `SOTA-BASELINE.md` records 93.40% mean on
  LongMemEval-S (465/500 on one repetition), ≈7,346 prompt tokens per question, with abstention
  measured at 29.25/30 on the abstention slice. The mechanisms on that path are session-aware
  retrieval, value-gated write admission, session budgets, supersession, and a layered turn
  resolver.
- Its `MemorySystem` contract is an *answering* contract: `answer(question, context, sessions)`
  and siblings (`answerSessions`, `answerTemporal`, `answerAssistant`, `answerAbstention`,
  `answerPreference`, `answerKnowledgeUpdate`). The inputs are a question and a context/session
  corpus; the output is an `Answer` string or `null` to abstain.
- Its ontology layer (`@agentix-e/cortex-memory/ontology`) is a pure value gate:
  `createOntologyGate(document)` compiles a declarative class/property document to shapes and
  projects to OWL, SHACL and JSON-LD; `validate(quads)` and `infer(quads)` are pure.
  `createCompilationGate(catalog, vocabulary, metrics)` compiles a catalogue and a vocabulary into
  a gate that plans a question by tier and admits artefacts for emission; by its own docstring it
  **does not execute** — it returns statements with parameters and provenance.
- The repository's own decision record (`DECISION-SEMANTIC-LAYER-ROUTE.md`) states the semantic
  kernel's eight exit criteria are closed, and that the kernel is wired to the product path.

### 1.2 microglia

- A feedback data flywheel as a library: `openMicroglia({ app, namespace, store })`, then
  `recall({ task, text, scope })` → pack, `begin` a run, `complete`, and feedback of six kinds
  (`rating`, `edit`, `preference`, `outcome`, `clarification`, `abstain`); `distill` folds
  feedback into scoped knowledge, recalled on the next request. It ships no UI and calls no model
  the host did not configure.
- Thirteen published subpaths: `protocol`, `evaluator`, `capture`, `apply`, `distill`, `memory`,
  `memory/node`, `transport`, `browser`, `eval`, `sql`, `store`, `control-plane`. Its `sql`
  adapter is measurement-side (tokenise, diff, execute, M-Schema, schema-link, value samples).
- It is the library the existing host-side connector fixture was written against
  (`docs/guide/78-microglia-connector.md`); in this repository that fixture lives in
  `test/fixtures/microglia/`, imported by no published package, and is typed structurally so it
  compiles against a linked checkout and the published package alike.

## 2. The coupling rule (already in force)

The product packages must not import either library, and must not carry their vocabulary.
nl2charts exposes generic hooks; a host writes the adapter; the adapter's compatibility test runs
in the CI gate. `docs/guide/78-microglia-connector.md` records the exact seam set as of round 431:
`PipelineOptions.observability`, `PipelineOptions.onTraceStart`, `PipelineOptions.recallOnFailure`,
`PromptOptions.knowledge`, `AskResult.traceId`. Round 432 moved the connector out of the product
packages into the host-side fixture and kept only the generic hooks.

Two consequences are load-bearing:

1. **A memory library can steer a prompt, never a number.** Recalled text is data placed in the
   prompt as a quoted block; it cannot change a metric definition, bypass the compiler or edit a
   result. Anything that changes the semantic model is an explicit edit by the host/user that
   goes through validation.
2. **An empty recall is byte-absent.** When a memory returns nothing, the prompt bytes are
   identical to a run without memory. This is what makes every existing reading a valid control.

## 3. The generic contracts nl2charts needs

None of these names a library. All are pure types in a product package, defaulting to something
that needs no library.

| Contract | Package | Purpose | Default |
| --- | --- | --- | --- |
| `ConversationStore` | `core/conversation` | load/append/clear turns for a `sessionId` | `createMemoryConversationStore` |
| `DialogueContextPort` (optional) | `ai` | render a bounded dialogue card from stored turns; the hook where a memory system can choose which turns matter | `renderDialogueCard` over the last N turns |
| `RecallSource` | `spec` | one `recall(request) → string \| undefined` across three named seams | absent |
| `schemaDigest` / `semanticModelDigest` | `core` | stable, content-addressed scope for a host to key memory on | computed |
| `observability` / `onTraceStart` / `recallOnFailure` / `traceId` | `ai` (existing) | the existing seam set | absent |

### 3.1 `RecallSource`

```ts
export type RecallSeam = 'repair-failure' | 'semantic-authoring' | 'before-answer';

export interface RecallRequest {
  readonly seam: RecallSeam;
  readonly question: string;
  readonly schemaDigest?: string;
  readonly modelDigest?: string;
  readonly failureClass?: string;
  readonly code?: string;
  readonly context?: string; // bounded: the rendered card or the failed attempt's diagnosis
}

export interface RecallSource {
  recall(request: RecallRequest): Promise<string | undefined> | string | undefined;
}
```

- `repair-failure` is the existing `recallOnFailure` seam, re-expressed with the richer request;
  the old hook stays and this one is additive.
- `semantic-authoring` lets a host put recalled rules in front of the model that authors a
  semantic model from a brief (the round-450 harness path). It is a prompt block; it adds no
  compiler behaviour.
- `before-answer` is **off by default**: the repository already measured that a rules block placed
  before the first answer lost 3.7pp on BIRD Mini-Dev, which is why `PromptOptions.knowledge` is
  opt-in and why `recallOnFailure` speaks only after a failed attempt. A host may turn it on and
  measure it.

`renderRecallText` rules: a non-empty recall is rendered as one quoted block with a heading;
whitespace-only is empty; a throwing `RecallSource` is swallowed and treated as empty (same
isolation rule as `onTraceStart`); the block is byte-stable for equal input.

## 4. cortex mapped onto the contracts

### 4.1 What fits

| Seam | How a host adapter uses cortex | Verdict |
| --- | --- | --- |
| `ConversationStore` + `DialogueContextPort` | Cortex's session-aware retrieval and budgets are the closest thing anyone in these repositories has to long-session context assembly. A host adapter implements `ConversationStore` over its own store and `DialogueContextPort` with cortex's session retrieval over the turns, returning a bounded card. The default last-N renderer remains the product default. | recommended, host-side, opt-in; value unmeasured in nl2charts |
| Model governance (outside the product) | Cortex's ontology gate validates a declared class/property document. nl2charts exports a semantic model as Ossie (`toOssie`), and a host can convert that export and validate it with `createOntologyGate` outside nl2charts. No product hook is needed for this. | optional host tooling; no product change |
| `RecallSource` | Cortex can back a recall source with remembered corrections/preferences keyed by `schemaDigest`/`modelDigest`; it would be one adapter among possible ones. | allowed; no special contract |

### 4.2 What does not fit

- **`MemorySystem.answer` as an answer path.** nl2charts answers are produced by executed
  queries; asking a memory model to answer from a corpus is a different task with a different
  truth condition. Substituting it would replace measurement with prose. Rejected.
- **Cortex's semantic kernel as nl2charts' semantic layer.** Cortex's "ontology" and
  "compilation" layers produce shapes/OWL projections and tiered *plans* over a catalogue and a
  vocabulary; they do not compile a metric query into SQL/SPARQL/Cypher, do not carry grain
  semantics or the fan-out guard, and explicitly do not execute. The overlap is conceptual
  ("semantics", "metrics"), not mechanical. Using it would be a second semantic layer beside the
  first — the drift this repository keeps paying for. Rejected.
- **A hard dependency on cortex-storage or cortex-memory in the product.** Violates the layering
  rule (core/ai may not depend on a storage stack) and would turn an optional host capability
  into an installation requirement. Rejected.

### 4.3 The honest state of evidence

No nl2charts reading involves cortex. Before a paid arm, the ceiling question is answerable at
zero call: on the frozen failure set, how many failures could a recalled turn, a session card or a
remembered correction even touch? If that ceiling is below the bar the repository already uses for
paid arms (a pre-registered net-win threshold), the axis closes in writing without a dispatch.

## 5. microglia mapped onto the contracts

### 5.1 What fits

| Seam | How a host adapter uses microglia | Verdict |
| --- | --- | --- |
| Observability → task/run lifecycle | Existing: the fixture opens one task per trace and one run per attempt, closes failed runs with the failure class. | shipped, measured |
| `recallOnFailure` → repair block | Existing: recall keyed by failure class; the block is appended to the repair turn only. | shipped, measured null on the frozen stratum |
| `RecallSource` (`semantic-authoring`) | A host records a corrected semantic model or a corrected metric query with `edit`, distils rules, and recalls them before the model authors a model from a brief. | candidate — zero-call ceiling first |
| Conversation feedback | In a session (design: `semantic-conversation.md`), a user's correction to a returned answer ("no, I meant paid orders") is recorded by the host through microglia's `edit`/`clarification`; the next session recalls the distilled lesson as a quoted prompt block. | candidate — same one host adapter |
| `clarification` on refusals | A refusal with `AMBIGUOUS_FOLLOWUP`/`UNRESOLVED_FOLLOWUP` carries candidates; a host can file the user's choice as a clarification. | candidate |

### 5.2 What does not fit

- **Letting microglia edit the semantic model.** A recalled rule is prompt text. Any change to a
  `MetricDefinition` is an explicit edit that is validated by `buildContext`/`compileQuery` and
  attributed to its author; a memory library does not hold write authority over the model.
  Rejected.
- **Using microglia's SQL adapter as a correctness oracle.** It is measurement-side (diff/execute
  helpers) and is not part of the product's guard or execution path. The product keeps its own
  guard and runner. Rejected.

### 5.3 Evidence to date (measured, and negative or below bar)

Rounds 431-434 measured the connector on frozen and live data: P2 delivered 10 packs on the live
store; P3 on a fresh store measured net -2; P0 with train pre-warming measured net +13 (p=0.0984),
below the 16-net bar; the P1 host-side semantic feedback arm on the 512-question semantic-failure
stratum won 95 and lost 95 (p=1.0), below the 20-net bar, and the mechanism was closed. So the
existing repair-recall seam has no measured gain, and the semantic-layer feedback idea has not
been priced at all. Any new arm (semantic-authoring recall, conversation feedback) must follow
the same route: a zero-call ceiling on frozen artifacts first, then a pre-registered paid arm with
a bar and a cost ceiling.

## 6. Adapter placement and conformance

- Adapters live in `test/fixtures/cortex/` and the existing `test/fixtures/microglia/`; they are
  imported by no published package. Both type the library structurally (`CortexHost`,
  `MicrogliaHost` declare only the members the adapter calls), so the fixture compiles against a
  linked checkout today and the published package tomorrow without edits.
- The conformance test set grows with the contracts: a store conformance suite (load/append/clear,
  bound, isolation between ids), a recall conformance suite (empty → byte-absent; throwing →
  swallowed; non-empty → one block; stable bytes), and a digest suite (same input → same digest,
  schema change → different digest).
- `check-layering`/the export checks stay the enforcement that no product package imports either
  library; the fixture tests are the enforcement that the contract is usable.

## 7. Phasing

Rounds follow the unified schedule in `sota-roadmap.md` (round 456), which renumbered this table
from round 455's lane-local numbering.

| Round | Scope | Model calls | Cost | Gate |
| --- | --- | --- | --- | --- |
| 457 | `ConversationStore`/`DialogueContextPort` contracts (shared with the conversation design); `RecallSource` + `renderRecallText`; digests | 0 | ¥0 | conformance suites; empty recall byte-identical; coverage ≥ 95% |
| 461 (done) | host-side cortex adapter fixture: `ConversationStore` + `DialogueContextPort` over a local cortex checkout; structural types; compatibility test (first half of the round) | 0 | ¥0 | `test/fixtures/cortex/adapter.ts` + `compat.test.ts` 7 tests: conformance; the checkout check validates the `MemorySystem` declaration in cortex-core source when no built dist exists; product packages unchanged |
| 461 (done) | host-side microglia adapter fixture extended to `RecallSource` (`semantic-authoring`, conversation feedback); structural types (second half of the round) | 0 | ¥0 | `test/fixtures/microglia/recall.ts` + `recall.test.ts` 5 tests; existing microglia connector tests stay green |
| 461 (done) | zero-call ceiling: replay frozen failure sets and the semantic-authoring artifacts to price the reachable questions of each new seam | 0 | ¥0 | `test/fixtures/host-seams-ceiling.ts`: `semantic-authoring` 18 scenarios / 15 model scenarios reachable < 16; conversation feedback 21 turns / 2 refusal turns reachable < 16; both closed in writing |
| 465 / 466 (optional) | pre-registered paid arm(s) for a seam that cleared its ceiling | per registration | ≤ ¥10 each | net-win bar from the registration |

## 8. Decision summary

| Question | Verdict |
| --- | --- |
| Can cortex be introduced optionally on the host side without coupling? | Yes — through `ConversationStore`, `DialogueContextPort` and `RecallSource`. No product import, no product vocabulary. |
| Does cortex enhance the semantic layer? | Not as a compiler or a model. It can supply session memory and host-side model governance around it. The semantic layer itself stays nl2charts'. |
| Can microglia be introduced optionally on the host side without coupling? | Yes — already is for observability and repair recall; the same generic seam (`RecallSource`) extends it to semantic authoring and conversations. |
| Does microglia enhance the semantic layer? | Only as recalled prompt knowledge about corrections; never as an authority over metric definitions. |
| Is either worth a paid dispatch now? | No. Existing microglia readings are null/below bar; cortex has no nl2charts reading. Next step is zero-call ceiling measurement. |
